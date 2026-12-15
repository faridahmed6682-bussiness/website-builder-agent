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
import { createHash, randomUUID } from 'node:crypto';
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

interface VerifyFilePayload {
  path: string;
  contentB64: string;
  /** C19-L7: permission bits (exec preserved) + mtime, materialized. */
  mode?: number;
  mtimeMs?: number;
}

interface VerifyJob {
  /** Client-generated UUID idempotency key (dedupe, H4). */
  jobId?: string;
  kind: VerifyKind;
  files: VerifyFilePayload[];
  /** kind==='script': package.json script name. */
  script?: string;
  timeoutMs?: number;
  /** kind==='tsc' without tsconfig.json: project-relative files to check. */
  tsFiles?: string[];
  /** C19-L7: empty directories to materialize (fidelity, not a drop). */
  emptyDirs?: string[];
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
   * AUDIT2 F1: collect had to drop fidelity (symlink / empty dir /
   * exec bit / secret file / env stub), so the remote tree was NOT
   * the local project. remoteVerify attaches the reasons and refuses
   * to believe a failure verdict under them (local fallback instead
   * of a bogus repair round); a success is returned flagged so
   * callers can treat it as advisory / non-deterministic.
   */
  advisory?: string[];
  /**
   * Machine-readable refusal the API side treats as "fall back to local"
   * (INSTALL_FAILED / RUNNER_UNAVAILABLE / BUSY) or mirrors locally
   * (TSCONFIG_OUTSIDE). A genuine script/tsc failure has no errorCode.
   */
  errorCode?: string;
}

export const VERIFY_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
/** AUDIT3 M2: API-side collect cap in RAW bytes. Base64 inflates by
 * 4/3, so collecting 32 MiB raw produced a ~43 MiB JSON body that
 * the worker's body cap always 413'd. 24 MiB raw -> 32 MiB base64,
 * inside the 34 MiB body limit (internalRoutes) with JSON overhead. */
export const VERIFY_COLLECT_MAX_BYTES = 24 * 1024 * 1024;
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
  // AUDIT1 F1: scrubbedEnv points npm_config_userconfig/globalconfig
  // at <tmpDir>/.npmrc-empty-{user,global}; a payload planting those
  // exact names could set scoped registries / proxies npm would obey
  // (env only outranks the DEFAULT registry). Reject the whole
  // planted-config namespace, any depth, case-insensitively.
  if (lower === '.npmrc-empty' || lower.startsWith('.npmrc-empty-')) return true;
  if (lower.endsWith('.pem') || lower.endsWith('.key')) return true;
  if (lower.endsWith('.p12') || lower.endsWith('.pfx')) return true;
  if (/^id_(rsa|ed25519|ecdsa|dsa)/.test(lower)) return true;
  if (/^credentials.*\.json$/.test(lower)) return true;
  // Audit5: same secret stores the shared deny-list names — never ship
  // the pairing registry, browser-profile key, or Google identity.
  if (lower === 'pairings.json' || lower.startsWith('pairings.json.')) return true;
  if (lower === 'browser-profile-enc-key' || lower.startsWith('browser-profile-enc-key.')) return true;
  if (/^google-identity.*\.json$/.test(lower)) return true;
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

/** Any `scheme:` prefix. `npm:` is peeled before this runs, so every
 * remaining scheme (file:/link:/workspace:/git+https:/catalog:/jsr:/
 * patch:/…) is non-registry by construction — fail closed instead of
 * enumerating schemes npm happens to reject today. */
const SPEC_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** One dependency spec must be a registry version/range/tag.
 * AUDIT1 F2: an `npm:` alias hides its real spec after the aliased
 * name's LAST '@' (`npm:y@file:../secret`, `npm:@scope/y@https://…`),
 * so the check must run on that inner spec (recursively — aliases
 * can nest), not on `y@file:…`; the alias NAME is the one place a
 * '/' is legitimate (the scope separator) and is validated as a
 * plain registry name. REAUDIT B1: everywhere else a registry
 * version/range/tag never contains '/' or '\' — npm reads a
 * multi-slash spec (`a/../../secret`) as a LOCAL DIRECTORY and
 * symlinks it into node_modules from outside the job dir, and the
 * old one-slash git-shorthand regex missed exactly that shape. So
 * reject any slash/backslash outright, plus any unknown scheme.
 * A bare `name@<spec>` value gets the same suffix check. */
function assertRegistrySpec(name: string, rawSpec: string): void {
  const v = rawSpec.trim();
  const reject = (): never => {
    throw new VerifyValidationError(
      `non-registry dependency spec rejected (${name}: ${v.slice(0, 60)}) — local fallback`,
    );
  };
  if (v.toLowerCase().startsWith('npm:')) {
    const inner = v.slice(4).trim();
    const at = inner.lastIndexOf('@');
    if (at > 0) {
      // Aliased package name must itself be a plain registry name
      // (its scope slash is the only slash allowed anywhere).
      if (!DEP_NAME_RE.test(inner.slice(0, at))) reject();
      assertRegistrySpec(name, inner.slice(at + 1));
    } else if (!DEP_NAME_RE.test(inner)) {
      reject();
    }
    return;
  }
  if (v.includes('/') || v.includes('\\')) reject();
  if (SPEC_SCHEME_RE.test(v)) reject();
  // scp-like git (`git@host:user/repo` — slash already rejects it,
  // this covers the colon form) and any other `name@<bad-spec>`:
  // check the suffix after the last '@' under the same rules.
  const at = v.lastIndexOf('@');
  if (at > 0) assertRegistrySpec(name, v.slice(at + 1));
}

/** npm `overrides` values are specs too, nested by selector keys
 * (`{x: "file:…"}`, `{"x@^1": {y: "git+…"}}`, `{".": "…"}`).
 * Recurse every string leaf. */
function assertRegistryOverrides(node: unknown, depth: number): void {
  if (depth > 8) {
    throw new VerifyValidationError('overrides nested too deep — local fallback');
  }
  if (typeof node === 'string') {
    assertRegistrySpec('overrides', node);
    return;
  }
  if (!isRecord(node)) return;
  for (const value of Object.values(node)) assertRegistryOverrides(value, depth + 1);
}

/** M2: only registry version specs may reach `npm install` on the
 * worker. file:/link:/git+/http-tarball specs are SSRF / local-path
 * reads from the worker's network position — reject before install;
 * the API side then falls back to local (parity for exotic projects).
 * AUDIT1 F2: also covers `overrides`; validateVerifyJob runs this on
 * EVERY payload package.json (workspace members included), not just
 * the root manifest. */
export function assertRegistryDepSpecs(pkgJsonText: string): void {
  let parsed: unknown;
  try { parsed = JSON.parse(pkgJsonText) as unknown; } catch { return; }
  if (!isRecord(parsed)) return;
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    if (!isRecord(parsed[section])) continue;
    for (const [name, spec] of Object.entries(parsed[section])) {
      if (typeof spec === 'string') assertRegistrySpec(name, spec);
    }
  }
  if (parsed.overrides !== undefined) assertRegistryOverrides(parsed.overrides, 0);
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
    const mode = typeof entry.mode === 'number' && Number.isInteger(entry.mode) && entry.mode >= 0 && entry.mode <= 0o777
      ? entry.mode : undefined;
    const mtimeMs = typeof entry.mtimeMs === 'number' && Number.isFinite(entry.mtimeMs) && entry.mtimeMs >= 0
      ? entry.mtimeMs : undefined;
    files.push({ path: rel, contentB64: b64, ...(mode !== undefined ? { mode } : {}), ...(mtimeMs !== undefined ? { mtimeMs } : {}) });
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
  // M2 + AUDIT1 F2: non-registry dep specs rejected before any
  // install — in EVERY payload manifest (workspace members reach
  // `npm install --prefix tmpDir` too), overrides included.
  for (const f of files) {
    if (f.path === 'package.json' || f.path.endsWith('/package.json')) {
      assertRegistryDepSpecs(Buffer.from(f.contentB64, 'base64').toString('utf8'));
    }
  }
  // Lockfile `resolved` URLs are fetch targets npm obeys verbatim:
  // only registry.npmjs.org may appear (an https tarball on any
  // other host, file:/link:/git+, or a workspace-relative path all
  // refuse -> local fallback). A lockfile too large to scan cheaply
  // refuses the install path outright instead of skipping the check
  // (the old >16MB skip was the bypass). npm-shrinkwrap.json is
  // honoured by npm install exactly like package-lock.json.
  // REAUDIT B1 residuals: scan lockfiles at ANY depth (a script may
  // install inside a subdir), and reject non-registry `version`
  // values too — an entry with `version: "file:…"`/`"https://…"`
  // and no `resolved` was previously unscanned. A resolved registry
  // version never contains '/' or '\' or a scheme.
  for (const lockEntry of files) {
    const lockName = lockEntry.path.split('/').pop() ?? lockEntry.path;
    if (lockName !== 'package-lock.json' && lockName !== 'npm-shrinkwrap.json') continue;
    if (lockEntry.contentB64.length > 16 * 1024 * 1024) {
      throw new VerifyValidationError(`${lockEntry.path} too large to verify (>16MB) — local fallback`);
    }
    const lockText = Buffer.from(lockEntry.contentB64, 'base64').toString('utf8');
    for (const m of lockText.matchAll(/"resolved"\s*:\s*"([^"]*)"/g)) {
      if (!m[1].startsWith('https://registry.npmjs.org/')) {
        throw new VerifyValidationError(
          `non-registry resolved URL in ${lockEntry.path} (${m[1].slice(0, 60)}) — local fallback`,
        );
      }
    }
    for (const m of lockText.matchAll(/"version"\s*:\s*"([^"]*)"/g)) {
      if (m[1].includes('/') || m[1].includes('\\') || SPEC_SCHEME_RE.test(m[1])) {
        throw new VerifyValidationError(
          `non-registry version in ${lockEntry.path} (${m[1].slice(0, 60)}) — local fallback`,
        );
      }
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
  const emptyDirs: string[] = [];
  if (job.emptyDirs !== undefined) {
    if (!Array.isArray(job.emptyDirs) || job.emptyDirs.length > VERIFY_MAX_FILES) {
      throw new VerifyValidationError('emptyDirs must be an array within the file cap');
    }
    for (const d of job.emptyDirs) emptyDirs.push(validateVerifyPath(d));
  }
  return {
    ...(jobId ? { jobId } : {}),
    kind,
    files,
    ...(emptyDirs.length > 0 ? { emptyDirs } : {}),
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
  // dir as HOME. NOTE: env scrubbing alone is NOT secret isolation —
  // same-UID project code could read /proc/<pid>/environ of the
  // supervisor (WORKER_SHARED_SECRET) and of warm MCP children (spawn
  // credentials). Pass4 C1 mitigation below (verify sandbox) covers
  // /proc for verify children when user namespaces are available;
  // when they are not, wireExecutors enforces MCP/verify mutual
  // exclusion instead. The supervisor environ remains the residual
  // in that fallback (see workerMain.ts).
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
  // 192 MB, not 128: a real scaffold tsc+vite build OOMs at 128
  // (test-scaffold-stub-precedence). The worker runs one verify job
  // at a time on its own 512 MB service with a low idle footprint,
  // so one 192 MB child heap fits the budget.
  env.NODE_OPTIONS = '--max-old-space-size=192 --max-semi-space-size=8';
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

// ===========================================================================
// Pass4 C1 — verify-child /proc sandbox.
//
// Threat: verify children execute project/dependency code (build/test
// scripts, npm lifecycle scripts during install) as the SAME UID as
// the worker. Env scrubbing does not stop that code reading
// /proc/<pid>/environ of sibling processes: the supervisor's initial
// environ still carries WORKER_SHARED_SECRET (workerMain.ts), and
// warm MCP children carry their spawn credentials in env. /proc
// environ is owner-readable, and same UID passes that check.
//
// Mitigation when the platform allows unprivileged user namespaces:
// run every verify command inside `unshare --user --map-root-user
// --mount`, bind-masking /dev/null over the environ+cmdline of every
// pid existing at spawn (supervisor, worker, warm MCP children),
// then drop the capability bounding set (setpriv) before exec'ing
// the real command so the masks cannot simply be unmounted from
// inside (verified: umount fails after the drop). Alternatives
// rejected empirically: a fresh procfs mount (--mount-proc /
// hidepid) fails EPERM under container masked-path mounts, and an
// empty tmpfs over all of /proc breaks the native tsc binary
// (Go runtime panics on readlink /proc/self/exe) — masking only the
// credential-bearing files keeps /proc/self/exe and friends working
// for the toolchain. Opt out with NEXUS_VERIFY_SANDBOX=off.
//
// Masking covers pids alive at spawn; an MCP child spawned DURING
// the job would not be masked. wireExecutors therefore always
// enforces MCP/verify mutual exclusion (purge + gate) regardless of
// sandbox state — the sandbox's job is the supervisor/worker
// environ, exclusion's job is MCP credentials. When namespaces are
// unavailable (probe fails — e.g. AppArmor userns restrictions,
// seccomp, non-Linux), verify still runs unsandboxed (never break
// the verdict path) with exclusion still applied; the supervisor
// environ secret remains readable in that fallback — a different
// UID / hidepid platform sandbox is the only full closure there.
//
// Residual even when sandboxed: same-UID filesystem access outside
// /proc (worker tmp dirs, readable files), signals to sibling
// processes, and raw-syscall namespace escapes by determined code
// are NOT closed by this. It removes the trivial environ read.
// ===========================================================================

const VERIFY_SANDBOX_MARKER = 'nexus-verify-sandbox-unavailable';
const VERIFY_SANDBOX_WRAPPER =
  'n=0; for d in /proc/[0-9]*; do'
  + ' mount --bind /dev/null "$d/environ" 2>/dev/null && n=$((n+1));'
  + ' mount --bind /dev/null "$d/cmdline" 2>/dev/null; done;'
  + ` [ "$n" -gt 0 ] || { echo ${VERIFY_SANDBOX_MARKER} >&2; exit 126; };`
  + ' exec setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all --nnp "$@"';

/** Pure argv builder (test-pinned): wrap one command in the sandbox. */
export function buildSandboxedCommand(
  command: string,
  argv: string[],
): { command: string; argv: string[] } {
  return {
    command: 'unshare',
    argv: [
      '--user', '--map-root-user', '--mount', '--propagation', 'private',
      'sh', '-c', VERIFY_SANDBOX_WRAPPER, 'sh', command, ...argv,
    ],
  };
}

let sandboxProbe: Promise<boolean> | null = null;
let sandboxWarned = false;

function sandboxOptedOut(): boolean {
  const v = (process.env.NEXUS_VERIFY_SANDBOX ?? '').trim().toLowerCase();
  return v === 'off' || v === '0' || v === 'false';
}

/** One cached probe of the exact sandbox chain (unshare + environ
 * bind-mask + setpriv cap drop). The probe child carries a canary
 * in its env and asserts no /proc/<pid>/environ readable from
 * inside contains it, and that /proc/self/exe still resolves (the
 * native tsc binary needs it). Never throws; false = run
 * unsandboxed (MCP exclusion upstream still applies). */
export function verifySandboxActive(): Promise<boolean> {
  sandboxProbe ??= (async (): Promise<boolean> => {
    if (process.platform !== 'linux' || sandboxOptedOut()) return false;
    const probeScript = [
      "const fs = require('fs');",
      "try { fs.readlinkSync('/proc/self/exe'); } catch { process.exit(1); }",
      "for (const e of fs.readdirSync('/proc')) {",
      "  if (!/^\\d+$/.test(e)) continue;",
      "  try { if (fs.readFileSync('/proc/' + e + '/environ', 'utf8').includes('nexus-sandbox-probe-canary')) process.exit(1); } catch {}",
      '}',
    ].join('\n');
    const probe = buildSandboxedCommand(process.execPath, ['-e', probeScript]);
    const ok = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (v: boolean): void => { if (!settled) { settled = true; resolve(v); } };
      try {
        const child = spawn(probe.command, probe.argv, {
          env: { PATH: process.env.PATH ?? '', NEXUS_SANDBOX_PROBE: 'nexus-sandbox-probe-canary' },
          stdio: 'ignore',
        });
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } done(false); }, 3_000);
        timer.unref();
        child.on('error', () => { clearTimeout(timer); done(false); });
        child.on('close', (code) => { clearTimeout(timer); done(code === 0); });
      } catch {
        done(false);
      }
    });
    if (!ok && !sandboxWarned) {
      sandboxWarned = true;
      console.warn('[verify] /proc sandbox unavailable (user namespaces blocked?) — verify children run unsandboxed; MCP/verify mutual exclusion applies, supervisor environ residual remains (Pass4 C1)');
    }
    return ok;
  })();
  return sandboxProbe;
}

/** Test hook: forget the cached probe (env/platform changes). */
export function resetVerifySandboxProbeForTests(): void {
  sandboxProbe = null;
  sandboxWarned = false;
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

/** A06-H1: live verify process groups, for worker shutdown. */
const activeVerifyPgids = new Set<number>();
export function killActiveVerifyTrees(): void {
  for (const pid of activeVerifyPgids) {
    try { process.kill(-pid, 'SIGTERM'); } catch { /* gone */ }
    const t = setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } }, 1000);
    t.unref();
  }
}
export function activeVerifyTreeCount(): number { return activeVerifyPgids.size; }

/** Spawn detached (own process group) so a timeout kills the whole tree
 * — npm -> sh -> vite/vitest workers included (R04: local execFile
 * timeout orphans grandchildren). Pass4 C1: sandboxed (environ-masked /proc)
 * whenever the probe passed; the wrapper execs the real command, so
 * pid/pgid/exit-code/signal semantics are unchanged. */
async function runCommand(
  command: string,
  argv: string[],
  cwd: string,
  timeoutMs: number,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<RunOutcome> {
  const sandboxed = await verifySandboxActive();
  const spawnSpec = sandboxed ? buildSandboxedCommand(command, argv) : { command, argv };
  return new Promise((resolve) => {
    let stdoutChunks: string[] = []; let stdoutChars = 0;
    let stderrChunks: string[] = []; let stderrChars = 0;
    const joinOut = (chunks: string[]): string => chunks.join('');
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const child = spawn(spawnSpec.command, spawnSpec.argv, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // A14-L5: chunk arrays, materialise+trim only past 2x cap.
    const append = (which: 'out' | 'err', chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      if (which === 'out') { stdoutChunks.push(text); stdoutChars += text.length; } else { stderrChunks.push(text); stderrChars += text.length; }
      const chars = which === 'out' ? stdoutChars : stderrChars;
      if (chars > VERIFY_OUTPUT_CAP_BYTES * 2) {
        const joined = joinOut(which === 'out' ? stdoutChunks : stderrChunks);
        const half = Math.floor(VERIFY_OUTPUT_CAP_BYTES / 2);
        const trimmed = joined.slice(0, half) + joined.slice(-half);
        if (which === 'out') { stdoutChunks = [trimmed]; stdoutChars = trimmed.length; }
        else { stderrChunks = [trimmed]; stderrChars = trimmed.length; }
      }
    };
    child.stdout?.on('data', (c: Buffer) => append('out', c));
    child.stderr?.on('data', (c: Buffer) => append('err', c));
    if (child.pid) activeVerifyPgids.add(child.pid);
    // AUDIT3 H1: mirror the API-side spawnHeavyChild settle
    // discipline. Settling only on `close` wedges the single verify
    // slot forever when a setsid'd grandchild inherits stdout/stderr
    // (pipes never drain, close never fires, leader long dead).
    // Settle from `exit` after a short drain window, and force-settle
    // (destroy our pipe ends) after the SIGKILL grace. All timers are
    // tracked and cleared on settle, and killGroup refuses to signal
    // after settle — a stale timer must never hit a reused PGID.
    const timers: NodeJS.Timeout[] = [];
    const later = (ms: number, fn: () => void): void => {
      const t = setTimeout(fn, ms);
      t.unref();
      timers.push(t);
    };
    const killGroup = (sig: NodeJS.Signals): void => {
      if (settled) return; // never signal a possibly-reused pgid
      try {
        if (child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try { child.kill(sig); } catch { /* already gone */ }
      }
    };
    let exitCode: number | null = null;
    let exited = false;
    const finish = (outcome: RunOutcome): void => {
      if (settled) return;
      settled = true;
      // Pass4 C1: sandbox mount failed at runtime despite a passing
      // probe — forget the probe so the next job re-probes (and the
      // MCP exclusion upstream re-engages if it now fails). A script
      // forging the marker only forces a re-probe, never a bypass:
      // this job already ran sandboxed-or-not on the old probe.
      if (sandboxed && outcome.exitCode === 126 && outcome.stderr.includes(VERIFY_SANDBOX_MARKER)) {
        sandboxProbe = null;
        console.warn('[verify] sandbox mount failed at runtime — probe invalidated, next job re-probes (Pass4 C1)');
      }
      if (child.pid) activeVerifyPgids.delete(child.pid);
      for (const t of timers) clearTimeout(t);
      signal?.removeEventListener('abort', onAbort);
      resolve({ ...outcome, stdout: capOutput(outcome.stdout), stderr: capOutput(outcome.stderr) });
    };
    const finishFromExit = (): void => {
      finish({ exitCode: timedOut || aborted ? -1 : (exitCode ?? -1), stdout: joinOut(stdoutChunks), stderr: joinOut(stderrChunks), timedOut, aborted });
    };
    // Single-armed kill sequence shared by timeout + abort:
    // SIGTERM -> 3s -> SIGKILL -> 2s -> force-settle.
    let killArmed = false;
    const armKillSequence = (): void => {
      if (killArmed || settled) return;
      killArmed = true;
      killGroup('SIGTERM');
      later(3_000, () => {
        killGroup('SIGKILL');
        later(2_000, () => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finishFromExit();
        });
      });
    };
    later(timeoutMs, () => {
      timedOut = true;
      armKillSequence();
    });
    // Abort propagation (H4): client disconnect kills the running tree.
    const onAbort = (): void => {
      aborted = true;
      armKillSequence();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('error', (err) => {
      finish({ exitCode: -1, stdout: joinOut(stdoutChunks), stderr: joinOut(stderrChunks) || err.message, timedOut, aborted, spawnError: err.message });
    });
    // A06-H1: reap leftover group members BEFORE settling:
    // SIGTERM -> grace -> SIGKILL, timers not cleared by settle
    // (settle happens only after the kill sequence). A setsid
    // escape remains a sandbox residual, documented.
    let reaping = false;
    const reapThenFinish = (): void => {
      if (settled || reaping) return;
      if (!child.pid) { finishFromExit(); return; }
      let alive = false;
      try { process.kill(-child.pid, 0); alive = true; } catch { alive = false; }
      if (!alive) { finishFromExit(); return; }
      reaping = true;
      killGroup('SIGTERM');
      later(1_000, () => {
        killGroup('SIGKILL');
        later(300, () => { child.stdout?.destroy(); child.stderr?.destroy(); finishFromExit(); });
      });
    };
    child.on('exit', (code) => {
      exited = true;
      exitCode = code;
      later(2_000, () => {
        if (settled) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
        reapThenFinish();
      });
    });
    child.on('close', (code) => {
      if (!exited) exitCode = code;
      reapThenFinish();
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
  ranges: Record<string, string>;
  devDeps: Record<string, unknown>;
  deps: Record<string, unknown>;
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
    // A06-M6: optional/peer + nested/workspace manifests count for
    // coverage — any uncovered declared dep forces install path
    // instead of a false copy-path verdict.
    const collect = (manifest: Record<string, unknown>): void => {
      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        if (!isRecord(manifest[section])) continue;
        for (const [name, spec] of Object.entries(manifest[section])) {
          if (!declared.includes(name)) declared.push(name);
          if (typeof spec === 'string' && !(name in ranges)) ranges[name] = spec;
        }
      }
      if (manifest.workspaces !== undefined) declared.push('__workspace_manifest__');
    };
    collect(parsed);
    for (const f of files) {
      if (f.path === 'package.json' || !f.path.endsWith('/package.json')) continue;
      try {
        const nested = JSON.parse(Buffer.from(f.contentB64, 'base64').toString('utf8')) as unknown;
        if (isRecord(nested)) collect(nested);
      } catch { declared.push('__unparseable_nested_manifest__'); }
    }
    return {
      scripts,
      declared,
      ranges,
      devDeps: isRecord(parsed.devDependencies) ? parsed.devDependencies : {},
      deps: isRecord(parsed.dependencies) ? parsed.dependencies : {},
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

/** Per-package copy bound: a hung `cp -aL` must not hold the single
 * verify slot indefinitely (AUDIT1 F6 / AUDIT3 M9). */
const COPY_PACKAGE_TIMEOUT_MS = 60_000;

interface CopyPackageOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Copy one package dereferencing symlinks. `cp -aL` is ~20x faster
 * than fs.cp on latency-bound filesystems (measured 11.3s -> ~1s for
 * the tsc seed closure in-sandbox); fs.cp is the portable fallback.
 * Timeout/abort kills cp and THROWS (no fs.cp retry — a hung copy
 * would just hang again); the caller falls through to install /
 * no-deps handling, and an aborted signal surfaces as ABORTED. */
async function copyPackage(src: string, dest: string, opts?: CopyPackageOptions): Promise<void> {
  if (opts?.signal?.aborted) throw new VerifyAbortedError('verify job aborted during deps copy');
  // Wall-clock deadline, not only the kill timer: under event-loop stall
  // (CI load) the child's close event can be processed after the budget
  // expired but before the timer callback runs, which used to settle as
  // 'ok' for a copy that overran. Every completion path below re-checks
  // elapsed time, and the fs.cp fallback shares this same deadline
  // instead of restarting (or ignoring) the clock.
  const deadline = Date.now() + (opts?.timeoutMs ?? COPY_PACKAGE_TIMEOUT_MS);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  if (process.platform !== 'win32') {
    const outcome = await new Promise<'ok' | 'failed' | 'timeout' | 'aborted'>((resolve) => {
      const child = spawn('cp', ['-aL', src, dest], {
        stdio: 'ignore',
        env: { PATH: process.env.PATH ?? '' },
      });
      let settled = false;
      const done = (v: 'ok' | 'failed' | 'timeout' | 'aborted'): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts?.signal?.removeEventListener('abort', onAbort);
        resolve(v);
      };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* gone */ }
        done('timeout');
      }, Math.max(0, deadline - Date.now()));
      timer.unref();
      const onAbort = (): void => {
        try { child.kill('SIGKILL'); } catch { /* gone */ }
        done('aborted');
      };
      opts?.signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', () => done(Date.now() >= deadline ? 'timeout' : 'failed'));
      child.on('close', (code) =>
        done(Date.now() >= deadline ? 'timeout' : code === 0 ? 'ok' : 'failed'));
    });
    if (outcome === 'ok') return;
    await fs.rm(dest, { recursive: true, force: true }).catch(() => undefined);
    if (outcome === 'aborted') throw new VerifyAbortedError('verify job aborted during deps copy');
    if (outcome === 'timeout') throw new Error(`deps copy timed out (${path.basename(src)})`);
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    await fs.rm(dest, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(`deps copy timed out (${path.basename(src)})`);
  }
  // fs.cp takes no AbortSignal (the option is silently ignored), so the
  // fallback cannot be interrupted mid-copy; racing it would leave a
  // background copy writing into dest after we remove it. Instead the
  // deadline/abort outcome is enforced on completion: an overrun copy
  // is removed and reported as timeout/aborted, never accepted as ok.
  try {
    await fs.cp(src, dest, {
      recursive: true,
      dereference: true,
      force: false,
      errorOnExist: false,
    });
  } catch (err) {
    await fs.rm(dest, { recursive: true, force: true }).catch(() => undefined);
    if (opts?.signal?.aborted) throw new VerifyAbortedError('verify job aborted during deps copy');
    if (Date.now() >= deadline) throw new Error(`deps copy timed out (${path.basename(src)})`);
    throw err;
  }
  if (opts?.signal?.aborted || Date.now() >= deadline) {
    await fs.rm(dest, { recursive: true, force: true }).catch(() => undefined);
    if (opts?.signal?.aborted) throw new VerifyAbortedError('verify job aborted during deps copy');
    throw new Error(`deps copy timed out (${path.basename(src)})`);
  }
}

/** Test hook: copyPackage timeout/abort discipline without a full job. */
export const copyPackageForTests = copyPackage;

async function copyDepsClosure(
  tmpDir: string,
  workerNM: string,
  seeds: string[],
  signal?: AbortSignal,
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
    if (signal?.aborted) throw new VerifyAbortedError('verify job aborted during deps copy');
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
      await copyPackage(item.src, item.dest, { signal });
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
      if (TOOLCHAIN_PACKAGES.has(name)) toolchainVersions.push(`${name}@${version}`);
      // C19-M3: EVERY declared range gates the copy path, not just
      // toolchain — zod@^3 must not verify against worker zod 4.
      // Unparseable/dist-tag ranges fail closed to a real install.
      const range = ranges[name];
      if (range !== undefined && !toolchainRangeSatisfied(range, version)) {
        covered = false;
        break;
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
      const stats = await copyDepsClosure(tmpDir, workerNM, presentSeeds, signal);
      const prov = `copy(${String(stats.packages)}pkgs,${String(stats.copyMs)}ms)` +
        (toolchainVersions.length > 0 ? ` ${toolchainVersions.join(' ')}` : '');
      return { error: null, provenance: prov };
    } catch (err) {
      if (err instanceof VerifyAbortedError) throw err;
      // Copy failed: fall through to install / no-deps handling.
      await fs.rm(path.join(tmpDir, 'node_modules'), { recursive: true, force: true }).catch(() => undefined);
    }
  }
  if (declared.length === 0) {
    if (workerNM) {
      const presentSeeds = [...seeds].filter((n) => workerPkgVersion(workerNM, n) !== null);
      try {
        const stats = await copyDepsClosure(tmpDir, workerNM, presentSeeds, signal);
        return { error: null, provenance: `copy(${String(stats.packages)}pkgs,${String(stats.copyMs)}ms)` };
      } catch (err) {
        if (err instanceof VerifyAbortedError) throw err;
        /* bins will be missing -> RUNNER_UNAVAILABLE */
      }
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
    await copyDepsClosure(tmpDir, workerNM, seedOnly, signal).catch(() => undefined);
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
  return tokens.slice(idx + 1).filter((t) => !/^--watch(All)?(=.*)?$/.test(t));
}

interface PlannedRun {
  steps: Array<{ command: string; argv: string[] }>;
  label: string;
}

/** Resolve build/test/script to direct bins where the shape is known
 * (saves the ~70MB npm parent, R04), else `npm run <name> --` exactly
 * like the local runner. Returns a refusal result for watch mode /
 * missing script / missing runner. */
/**
 * C19-M6/L2: shell-segment parsing for script trust. A vite build /
 * tsc / watch command only counts on the SUCCESS path: `vite build
 * || true` swallows failure, `true || vite build` may never run it,
 * and a pipe masks the exit status — none of those may verify clean.
 * Segments split on &&, ||, ;, |, & with the preceding operator kept.
 */
interface ScriptSegment { op: string; text: string }
function scriptSegments(script: string): ScriptSegment[] {
  const out: ScriptSegment[] = [];
  const re = /(\|\||&&|[;|&])/g;
  let last = 0;
  let op = '';
  let m: RegExpExecArray | null;
  while ((m = re.exec(script))) {
    out.push({ op, text: script.slice(last, m.index) });
    op = m[1];
    last = m.index + m[1].length;
  }
  out.push({ op, text: script.slice(last) });
  return out;
}
/** Strip env/cross-env prefixes and VAR=value assignments; return words. */
function segmentWords(text: string): string[] {
  let words = text.trim().split(/\s+/).filter(Boolean);
  for (;;) {
    if (words[0] === 'cross-env' || words[0] === 'env') { words = words.slice(1); continue; }
    if (words[0] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) { words = words.slice(1); continue; }
    break;
  }
  return words;
}
function segmentHead(text: string): string {
  const w = segmentWords(text)[0] ?? '';
  return w.replace(/^.*\//, '').replace(/\.(cmd|exe|bat)$/i, '');
}
/** True when segment i runs unconditionally-ish and its failure is not
 * swallowed by a following || / pipe segment. */
function segmentOnSuccessPath(segs: ScriptSegment[], i: number): boolean {
  if (segs[i].op === '||' || segs[i].op === '|') return false;
  const next = segs[i + 1];
  if (next && (next.op === '||' || next.op === '|')) return false;
  return true;
}
export function scriptInvokesViteBuild(script: string): boolean {
  const segs = scriptSegments(script);
  return segs.some((seg, i) => {
    if (!segmentOnSuccessPath(segs, i)) return false;
    const words = segmentWords(seg.text);
    const head = segmentHead(seg.text);
    if (head === 'vite') return words[1] === 'build';
    if (head === 'npx' || head === 'bunx') {
      const rest = words.slice(1).filter((w) => !w.startsWith('-'));
      return (rest[0] ?? '').replace(/^.*\//, '') === 'vite' && rest[1] === 'build';
    }
    return false;
  });
}

export function scriptUsesWatchMode(script: string): boolean {
  script = script.replace(/--watch(All)?=(?:false|0|no)\b/gi, '');
  // C19-L2: segment-head detection — cross-env prefixes stripped,
  // npx tsc -w / vite --host / next dev / npm run dev caught, and
  // `echo --watch` no longer refused.
  for (const seg of scriptSegments(script)) {
    const words = segmentWords(seg.text);
    const head = segmentHead(seg.text);
    const rest = words.slice(1);
    const hasWatchFlag = rest.some((w) => w === '-w' || w === '--watch' || w.startsWith('--watch='));
    // A19-L2/VER-L6: vitest/jest (etc.) watch flags hang the runner —
    // the C19-L2 segment-head rewrite dropped these heads, so
    // `vitest run --watch` was strip-and-run instead of refused.
    const hasRunnerWatchFlag = rest.some((w) => w === '--watch' || w === '--watchAll' || w.startsWith('--watch=') || w.startsWith('--watchAll='));
    const effHead = (head === 'npx' || head === 'bunx')
      ? (rest.filter((w) => !w.startsWith('-'))[0] ?? '').replace(/^.*\//, '')
      : ((head === 'pnpm' || head === 'yarn') && words[1] === 'exec')
        ? (words[2] ?? '').replace(/^.*\//, '')
        : head;
    if ((effHead === 'vitest' || effHead === 'jest' || effHead === 'mocha' || effHead === 'ava') && hasRunnerWatchFlag) return true;
    if (head === 'tsc' && hasWatchFlag) return true;
    if (head === 'npx' || head === 'bunx') {
      const cmd = rest.filter((w) => !w.startsWith('-'));
      if ((cmd[0] ?? '').replace(/^.*\//, '') === 'tsc' && hasWatchFlag) return true;
      if ((cmd[0] ?? '').replace(/^.*\//, '') === 'vite' && cmd[1] !== 'build') return true;
    }
    if ((head === 'pnpm' || head === 'yarn') && words[1] === 'exec') {
      const cmd = (words[2] ?? '').replace(/^.*\//, '');
      if (cmd === 'tsc' && hasWatchFlag) return true;
      if (cmd === 'vite' && words[3] !== 'build') return true;
    }
    // VER-L6: `vite build --watch` never exits either.
    if ((effHead === 'vite' || effHead === 'next' || effHead === 'astro' || effHead === 'nuxt' || effHead === 'rollup' || effHead === 'esbuild' || effHead === 'parcel') && hasWatchFlag) return true;
    if (head === 'vite' && rest[0] !== 'build') return true;
    if ((head === 'next' || head === 'astro' || head === 'nuxt') && rest[0] === 'dev') return true;
    if ((head === 'npm' || head === 'pnpm' || head === 'yarn') && rest[0] === 'run' && rest[1] === 'dev') return true;
    if (head === 'nodemon') return true;
    if (head === 'node' && hasWatchFlag) return true;
    if (head === 'tsx' && (rest[0] === 'watch' || hasWatchFlag)) return true;
    if (head === 'webpack' && hasWatchFlag) return true;
  }
  return false;
}

export function parseFailedTestCount(text: string): number {
  let failed = 0;
  for (const m of text.matchAll(/(\d+)\s+failed\b/gi)) failed = Math.max(failed, Number(m[1]));
  for (const m of text.matchAll(/Tests?:\s+(\d+)\s+failed/gi)) failed = Math.max(failed, Number(m[1]));
  return failed;
}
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
    // C25-M2: tsc resolves to the explicit @typescript/native bin
    // when seeded — .bin/tsc is a collision winner vs @typescript/old.
    if (name === 'tsc') {
      const native = path.join(tmpDir, 'node_modules', '@typescript', 'native', 'bin', 'tsc');
      try { if (fsSync.statSync(native).isFile()) return native; } catch { /* fall through */ }
    }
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
    if (kind === 'build' && (typeof pkg?.devDeps.vite === 'string' || typeof pkg?.deps.vite === 'string')) {
      const bin = localBin('vite');
      if (bin) return { steps: [{ command: bin, argv: ['build'] }], label: 'vite build (local bin)' };
      return refusal(startedAt, 'vite is a devDependency but no local vite binary was found after install.', 'RUNNER_UNAVAILABLE');
    }
    return refusal(startedAt, `No "${scriptName}" script in package.json — nothing to run.`, 'NO_SCRIPT');
  }
  if (scriptUsesWatchMode(script)) {
    return refusal(
      startedAt,
      `Cannot run ${scriptName} — the script uses --watch mode, which never exits. Remove --watch from the script, then retry.`,
      'NO_RUNNER',
    );
  }
  const hasPrePost = Boolean(scripts[`pre${scriptName}`] || scripts[`post${scriptName}`]);
  // A19-M7: a build script that never invokes vite (tsc --noEmit / echo ok)
  // must not pass a Vite project unverified — append a real vite build.
  const hasViteConfig = ['vite.config.ts','vite.config.js','vite.config.mjs','vite.config.cjs','vite.config.mts','vite.config.cts'].some((n)=>{try{return fsSync.statSync(path.join(tmpDir,n)).isFile();}catch{return false;}});
  const needsViteBuild = kind === 'build' && !scriptInvokesViteBuild(script) && (typeof pkg?.devDeps.vite === 'string' || typeof pkg?.deps.vite === 'string' || hasViteConfig);
  const withVite = (plan: PlannedRun): PlannedRun | VerifyResult => {
    if (!needsViteBuild) return plan;
    const bin = localBin('vite');
    if (!bin) return refusal(startedAt, 'vite is present (devDependency/config) but no local vite binary was found after install — build script does not invoke vite, so bundling is unverified.', 'RUNNER_UNAVAILABLE');
    return { steps: [...plan.steps, { command: bin, argv: ['build'] }], label: `${plan.label} + vite build (forced)` };
  };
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
      return withVite({ steps, label: `${script} (direct bins)` });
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
  return withVite(npmRun);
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
// AUDIT3 H3: retention is count- AND byte-capped (each result can
// hold ~512KB of capped output; hundreds of fast jobs inside the TTL
// were an unbounded heap retention on the 512MB worker), and a prune
// timer reclaims expired entries even when no new job arrives.
// Eviction removes oldest SETTLED entries first — in-flight entries
// (bounded by the queue cap) are never evicted, so a concurrent
// retry still dedupes. An evicted jobId that retries re-executes:
// caps are sized far above any real wake-retry window.
export const VERIFY_DEDUPE_MAX_ENTRIES = 32;
export const VERIFY_DEDUPE_MAX_BYTES = 4 * 1024 * 1024;
interface DedupeEntry {
  payloadHash: string;
  promise: Promise<VerifyResult>;
  expiresAt: number;
  /** Retained result bytes (stdout+stderr), 0 while in flight. */
  bytes: number;
}
const dedupe = new Map<string, DedupeEntry>();
let dedupePruneTimer: NodeJS.Timeout | null = null;

function pruneDedupe(): void {
  const now = Date.now();
  for (const [id, entry] of dedupe) {
    if (entry.expiresAt !== 0 && entry.expiresAt <= now) dedupe.delete(id);
  }
  let retainedBytes = 0;
  for (const entry of dedupe.values()) retainedBytes += entry.bytes;
  // Map order = insertion order = oldest first.
  for (const [id, entry] of dedupe) {
    if (dedupe.size <= VERIFY_DEDUPE_MAX_ENTRIES && retainedBytes <= VERIFY_DEDUPE_MAX_BYTES) break;
    if (entry.expiresAt === 0) continue; // in flight: never evict
    dedupe.delete(id);
    retainedBytes -= entry.bytes;
  }
}

function ensureDedupePruneTimer(): void {
  if (dedupePruneTimer) return;
  dedupePruneTimer = setInterval(pruneDedupe, 60_000);
  dedupePruneTimer.unref();
}

/** Test hook: dedupe retention shape (entries + retained bytes). */
export function dedupeStatsForTests(): { entries: number; retainedBytes: number } {
  let retainedBytes = 0;
  for (const entry of dedupe.values()) retainedBytes += entry.bytes;
  return { entries: dedupe.size, retainedBytes };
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
  const payloadHash = createHash('sha256').update(JSON.stringify(rawJob) ?? '').digest('hex');
  if (rawJobId && /^[A-Za-z0-9-]{8,64}$/.test(rawJobId)) {
    const hit = dedupe.get(rawJobId);
    if (hit) {
      if (hit.payloadHash !== payloadHash) {
        return Promise.reject(new VerifyValidationError('jobId reused with a different payload'));
      }
      return hit.promise;
    }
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
    const entry: DedupeEntry = { payloadHash, promise, expiresAt: 0, bytes: 0 };
    dedupe.set(job.jobId, entry);
    ensureDedupePruneTimer();
    promise.then(
      (result) => {
        // REAUDIT B4: an ABORTED result is no verdict at all (the
        // first attempt's disconnect is precisely what aborted the
        // job) — never cache it, or the ambiguous-failure retry
        // hits this entry and believes ABORTED. Evict like a throw
        // so the retry re-executes fresh.
        if (result.errorCode === 'ABORTED') {
          if (dedupe.get(job.jobId as string) === entry) dedupe.delete(job.jobId as string);
          return;
        }
        entry.expiresAt = Date.now() + VERIFY_DEDUPE_TTL_MS;
        entry.bytes = result.stdout.length + result.stderr.length;
        pruneDedupe();
      },
      () => {
        // Don't let a failed/aborted execution poison the key for
        // 10min: only finished results dedupe. (BUSY/validation
        // never cached.)
        if (dedupe.get(job.jobId as string) === entry) dedupe.delete(job.jobId as string);
      },
    );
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
      // C19-L7: preserve exec bit + mtime through materialization.
      if (file.mode !== undefined) await fs.chmod(dest, file.mode).catch(() => undefined);
      if (file.mtimeMs !== undefined) {
        const when = new Date(file.mtimeMs);
        await fs.utimes(dest, when, when).catch(() => undefined);
      }
    }
    for (const dir of job.emptyDirs ?? []) {
      const dest = path.resolve(tmpDir, ...dir.split('/'));
      if (!dest.startsWith(tmpDir + path.sep)) {
        throw new VerifyValidationError(`emptyDir escapes tmp dir: ${dir}`);
      }
      await fs.mkdir(dest, { recursive: true });
    }
    // AUDIT1 F1 defense in depth: the npm user/global config paths
    // scrubbedEnv points npm at live inside tmpDir. Validation
    // already rejects planted .npmrc-empty-* payload names; still,
    // (re)write them EMPTY after materialization so nothing in the
    // payload tree can ever be the config npm reads (scoped
    // registry / proxy SSRF).
    await fs.writeFile(path.join(tmpDir, '.npmrc-empty-user'), '');
    await fs.writeFile(path.join(tmpDir, '.npmrc-empty-global'), '');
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
      // tsc bin from the per-job copy/install, never the shared
      // tree; explicit @typescript/native path when seeded (C25-M2
      // bin collision), .bin/tsc only as the install-only fallback.
      const nativeTscBin = path.join(tmpDir, 'node_modules', '@typescript', 'native', 'bin', 'tsc');
      const tscBin = (() => { try { return fsSync.statSync(nativeTscBin).isFile() ? nativeTscBin : path.join(tmpDir, 'node_modules', '.bin', 'tsc'); } catch { return path.join(tmpDir, 'node_modules', '.bin', 'tsc'); } })();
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
    // AUDIT2 F2: the script timeout budget starts at script spawn,
    // not at job start — deps copy/install (up to 2x120s) must not
    // shrink it. Locally install and script are separate budgets;
    // a cold worker install previously left healthy builds seconds
    // to run and produced false timeout verdicts. Multi-step plans
    // share the one script deadline (local `tsc && vite build`
    // shares the script timeout the same way).
    const scriptDeadline = Date.now() + timeoutMs;
    for (const step of plan.steps) {
      if (signal?.aborted) {
        return resultFrom(
          { exitCode: -1, stdout: combinedStdout, stderr: combinedStderr, timedOut: false, aborted: true },
          startedAt, plan.label, 'ABORTED', meta,
        );
      }
      const remaining = scriptDeadline - Date.now();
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
    // C19-M6: `vitest run || true` exits 0 with failing tests — a
    // parsed failed count > 0 is a failure verdict, never clean.
    const failedCount = parseFailedTestCount(`${combinedStdout}\n${combinedStderr}`);
    return resultFrom(
      { exitCode: failedCount > 0 ? 1 : 0, stdout: capOutput(combinedStdout), stderr: capOutput(combinedStderr), timedOut: false },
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

/** AUDIT3 H6: read at most capBytes+1 bytes, never whole-file.
 * O_NOFOLLOW (posix) so a symlink swapped in after the walk cannot
 * redirect the read outside the project. Returns null when the file
 * exceeds the cap or cannot be opened as a plain file. */
async function readFileCapped(
  abs: string,
  capBytes: number,
  truncate = false,
): Promise<Buffer | null> {
  let handle: fs.FileHandle;
  try {
    const noFollow = fsSync.constants.O_NOFOLLOW ?? 0;
    handle = await fs.open(abs, fsSync.constants.O_RDONLY | noFollow);
  } catch {
    return null;
  }
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const room = capBytes + 1 - total;
      if (room <= 0) {
        // Over cap (cap+1th byte seen): refuse, or keep the capped
        // head when the caller only needs a prefix (.env keys).
        return truncate ? Buffer.concat(chunks, capBytes) : null;
      }
      const buf = Buffer.alloc(Math.min(64 * 1024, room));
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > capBytes && !truncate) return null;
      chunks.push(buf.subarray(0, Math.min(bytesRead, capBytes - (total - bytesRead))));
    }
    return Buffer.concat(chunks, total);
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Fidelity the payload cannot carry (AUDIT2 F1). Any of these makes
 * the remote tree differ from the local project, so a remote
 * FAILURE under them is advisory only — remoteVerify falls back to
 * local instead of letting it drive a bogus repair round. */
type VerifyFidelityDrop =
  | 'symlink'
  | 'empty-dir'
  | 'exec-bit'
  | 'secret-file'
  | 'env-stub'
  | 'skipped-dir'
  | 'non-file'
  | 'hardlink'
  | 'changed-during-collect';

/**
 * Collect project files for the RPC, stat-first: walk + stat everything
 * (skipping node_modules/.git/dist, symlinks, and secret files per
 * isSecretFileName) and only read contents when the total fits the
 * budget. Returns null when over budget / over caps — caller falls
 * back to local. Default budget is the 24 MiB raw collect cap (M2:
 * base64 + JSON must fit the worker body limit).
 *
 * P13 .env stub: real .env* values never ship, but Vite builds read
 * import.meta.env / loadEnv at config time. When root .env* files are
 * excluded, a keys-only stub `.env` (KEY= empty) is synthesized from
 * their key NAMES so presence asserts pass without leaking values.
 *
 * AUDIT3 H6: every read is capped (env harvest: first 64 KiB, key
 * names live there; payload files: remaining budget + 1) so a huge
 * .env or a file growing/swapping between stat and read can never
 * allocate past the budget. A size change between stat and read is
 * a fidelity drop (snapshot no longer matches the tree).
 */
export async function collectProjectFiles(
  projectDir: string,
  budgetBytes: number = VERIFY_COLLECT_MAX_BYTES,
  opts?: {
    onEnvStub?: (keyCount: number) => void;
    onFidelityDrop?: (drops: VerifyFidelityDrop[]) => void;
    /** C19-L7: empty dirs carried in the job, not dropped. */
    onEmptyDirs?: (dirs: string[]) => void;
  },
): Promise<VerifyFilePayload[] | null> {
  const found: Array<{ rel: string; abs: string; size: number; mode: number; mtimeMs: number; ctimeMs: number; ino: number }> = [];
  const envStubKeys = new Set<string>();
  const drops = new Set<VerifyFidelityDrop>();
  const visitedDirs: string[] = [];
  let rootDistSkipped = false;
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
    if (relDir) visitedDirs.push(relDir);
    for (const entry of entries) {
      entriesSeen += 1;
      if (entriesSeen > 20_000) return null;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        // A symlinked node_modules/.git is the worker-supplied tree
        // by design, not a fidelity loss; any other symlink is
        // (REAUDIT B2: a symlinked dist/.next/… drops its target's
        // contents exactly like the real dir does).
        if (relDir === '' && entry.name === 'dist') rootDistSkipped = true;
        else if (entry.name !== 'node_modules' && entry.name !== '.git') {
          drops.add(COLLECT_SKIP_DIRS.has(entry.name) ? 'skipped-dir' : 'symlink');
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (COLLECT_SKIP_DIRS.has(entry.name)) {
          // REAUDIT B2: dist/.next/.cache/coverage are skipped at
          // any depth, so the remote tree lacks files the local
          // project has (src importing ../dist/data.json) — a
          // remote failure under that drop is advisory, never
          // believed. node_modules/.git are worker-supplied /
          // irrelevant by design and stay exempt.
          // A19-L5: root dist/ is build output, not source — exempt.
          if (relDir === '' && entry.name === 'dist') rootDistSkipped = true;
          else if (entry.name !== 'node_modules' && entry.name !== '.git') drops.add('skipped-dir');
        } else {
          stack.push({ rel, depth: depth + 1 });
        }
        continue;
      }
      if (!entry.isFile()) {
        // FIFO/socket/device: cannot ride the payload (REAUDIT B2).
        drops.add('non-file');
        continue;
      }
      // Never ship secrets to the worker (M4 denylist).
      if (isSecretFileName(entry.name)) {
        // Root .env* (not .env.example): harvest key names for the stub.
        if (relDir === '' && /^\.env($|\.)/.test(entry.name)) {
          drops.add('env-stub');
          const head = await readFileCapped(path.join(projectDir, entry.name), 64 * 1024, true);
          if (head) {
            for (const line of head.toString('utf8').split(/\r?\n/)) {
              if (envStubKeys.size >= 512) break;
              const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
              if (m) envStubKeys.add(m[1]);
            }
          }
        } else {
          drops.add('secret-file');
        }
        continue;
      }
      let stat: fsSync.Stats;
      try {
        // lstat, not stat: a symlink swapped in after readdir must
        // not be followed into the payload.
        stat = await fs.lstat(path.join(projectDir, ...rel.split('/')));
      } catch {
        continue;
      }
      if (!stat.isFile()) {
        drops.add('changed-during-collect');
        continue;
      }
      // C19-L7: exec bit + mtime ride the payload (no drop); a
      // hardlink's identity cannot, so it is named.
      if (stat.nlink > 1) drops.add('hardlink');
      total += stat.size;
      if (total > budgetBytes) return null;
      found.push({ rel, abs: path.join(projectDir, ...rel.split('/')), size: stat.size, mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino });
      if (found.length > VERIFY_MAX_FILES) return null;
    }
  }
  // Empty dirs vanish in a files-only payload — including dirs whose
  // only contents were empty dirs / dropped entries.
  // C19-L7: empty dirs are materialized worker-side via the job.
  const emptyDirs = visitedDirs.filter((dir) => !found.some((f) => f.rel.startsWith(`${dir}/`)));
  if (emptyDirs.length > 0) opts?.onEmptyDirs?.(emptyDirs);
  const files: VerifyFilePayload[] = [];
  let readTotal = 0;
  for (const f of found) {
    // Capped read (H6): allocation is bounded by the remaining
    // budget no matter how the file grew since stat.
    const content = await readFileCapped(f.abs, budgetBytes - readTotal);
    if (content === null) return null;
    if (content.length !== f.size) drops.add('changed-during-collect');
    // C19-L7: same-size change between stat and read — re-stat and
    // compare identity/timestamps.
    const after = await fs.lstat(f.abs).catch(() => null);
    if (!after || after.ino !== f.ino || after.size !== f.size || after.mtimeMs !== f.mtimeMs || after.ctimeMs !== f.ctimeMs) {
      drops.add('changed-during-collect');
    }
    readTotal += content.length;
    files.push({ path: f.rel, contentB64: content.toString('base64'), mode: f.mode, mtimeMs: f.mtimeMs });
  }
  // B19-M4: root dist exempt only when no collected source references it.
  if (rootDistSkipped) {
    // C19-M4: any quoted/backtick string containing dist as a path
    // segment (./dist, ../dist, /dist/app.js, "dist", script text
    // "node dist/x.js", path.join(__dirname,"dist","x")) counts;
    // distribution/ does not. All text-ish files scanned.
    const distRef = /(?:['"`]dist(?:\/|['"`])|['"`][^'"`\n]*[^A-Za-z0-9_-]dist(?:\/|['"`]))/;
    const referenced = files.some((f) => {
      if (/\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|zip|gz|pdf|wasm|bin|exe|dll|so|dylib)$/i.test(f.path)) return false;
      const buf = Buffer.from(f.contentB64, 'base64');
      if (!buf.includes('dist')) return false;
      return distRef.test(buf.toString('utf8'));
    });
    if (referenced) drops.add('skipped-dir');
  }
  if (envStubKeys.size > 0 && !files.some((f) => f.path === '.env')) {
    const stub = [...envStubKeys].sort().map((k) => `${k}=`).join('\n') + '\n';
    files.push({ path: '.env', contentB64: Buffer.from(stub, 'utf8').toString('base64') });
    opts?.onEnvStub?.(envStubKeys.size);
  }
  if (drops.size > 0) opts?.onFidelityDrop?.([...drops]);
  return files;
}


export interface RemoteVerifyOptions {
  workerUrl?: string;
  secret?: string;
  /** Wake-retry budget for health/502/503 (default 75s). Tests shrink it. */
  wakeBudgetMs?: number;
  /** Total deadline across wake + all POST attempts (default
   * VERIFY_TOTAL_DEADLINE_CAP_MS). Tests shrink it. */
  totalDeadlineMs?: number;
  log?: (message: string) => void;
  /** Caller abort: stops health retries and aborts the in-flight POST. */
  signal?: AbortSignal;
}

/** Minimum shared-secret length, mirroring the worker's
 * WORKER_SECRET_MIN_LENGTH (internalRoutes) and the MCP client's
 * floor — not imported, so the API bundle never pulls the worker
 * routes in. REAUDIT W5: the verify client previously had no
 * floor, so a short secret + project files POSTed to any host
 * faking worker health. */
export const VERIFY_WORKER_SECRET_MIN_LENGTH = 32;

// Short-secret loud log, once per worker base per process. The
// secret value itself is never logged.
const notedShortVerifySecrets = new Set<string>();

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
  // REAUDIT W5: enforce the >=32-char floor client-side, before
  // anything is sent — a short, guessable secret (and the project
  // payload) must never reach a host that merely fakes the
  // unauthenticated health body. Loud, once per base, local
  // fallback — same shape as the MCP client.
  if (secret.length < VERIFY_WORKER_SECRET_MIN_LENGTH) {
    if (!notedShortVerifySecrets.has(validated.base)) {
      notedShortVerifySecrets.add(validated.base);
      (log ?? ((m: string) => console.warn(m)))(
        `[worker-fallback] WORKER_SHARED_SECRET is shorter than ${String(VERIFY_WORKER_SECRET_MIN_LENGTH)} characters — remote verify disabled, executing locally; set the same >=${String(VERIFY_WORKER_SECRET_MIN_LENGTH)}-character secret on both services to re-enable the worker`,
      );
    }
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
    signal: opts?.signal, secret: cfg.secret,
  });
  return outcome === 'worker';
}

// REAUDIT B4: ABORTED is no verdict (job killed by a disconnect),
// never a believed failure — fall back local like BUSY.
const FALLBACK_ERROR_CODES = new Set(['INSTALL_FAILED', 'RUNNER_UNAVAILABLE', 'BUSY', 'ABORTED', 'NO_SCRIPT', 'NO_RUNNER']);

/** Deps-copy allowance inside the POST deadline (closure copy is
 * bounded per package; a full toolchain closure is seconds, this is
 * generous headroom for a cold/slow worker disk). */
const VERIFY_COPY_ALLOWANCE_MS = 60_000;
/** Longest script budget a queued-ahead job can hold (build). */
const VERIFY_MAX_SCRIPT_MS = 180_000;

/** REAUDIT B4: hard cap on the TOTAL remote-verify deadline —
 * wake + every POST attempt share this one budget (remaining-time,
 * never a fresh per-attempt deadline). The uncapped queue math
 * below is ~74 min per attempt and retries tripled it (~3.7 h
 * pinned in one verify call, verdict describing an hour-old tree,
 * dedupe long expired so the retry re-executed anyway). 20 min
 * still covers wake + a realistic queue + double install + the
 * longest script; past it the caller falls back local (the named
 * trade: a still-queued remote job may finish beside the local
 * run — bounded, and ABORTED results are never dedupe-cached). */
export const VERIFY_TOTAL_DEADLINE_CAP_MS = 20 * 60_000;

/**
 * AUDIT2 F3: the POST deadline must cover everything the worker may
 * legitimately spend before answering — wake, QUEUE WAIT behind a
 * full byte-budgeted queue, deps copy, install + legacy-peer-deps
 * retry, and the script itself. The old wake+install+timeout
 * deadline aborted still-running jobs, then the caller re-ran the
 * identical build/test locally (double execution + double RAM peak,
 * local verdict racing the remote one). REAUDIT B4 caps the total
 * at VERIFY_TOTAL_DEADLINE_CAP_MS; remoteVerify spends it as one
 * remaining-time budget across wake and all retries.
 */
export function verifyPostDeadlineMs(wakeBudgetMs: number, timeoutMs: number): number {
  const perJobAhead =
    VERIFY_COPY_ALLOWANCE_MS + 2 * VERIFY_INSTALL_TIMEOUT_MS + VERIFY_MAX_SCRIPT_MS;
  const ownJob =
    VERIFY_COPY_ALLOWANCE_MS + 2 * VERIFY_INSTALL_TIMEOUT_MS + timeoutMs;
  return Math.min(
    wakeBudgetMs + VERIFY_MAX_QUEUE * perJobAhead + ownJob + 30_000,
    VERIFY_TOTAL_DEADLINE_CAP_MS,
  );
}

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
 * double-execute. 400/401/BUSY never retry. AUDIT2 F3: the POST
 * deadline covers queue+copy+double-install+script
 * (verifyPostDeadlineMs), and an ambiguous post-POST network failure
 * retries the same jobId (dedupe = same execution) twice before any
 * local fallback, so local re-execution beside a still-running
 * remote job needs the worker unreachable across all retries.
 * REAUDIT B4: that deadline is capped (20 min) and spent as ONE
 * remaining-time budget across wake + all attempts.
 * AUDIT2 F1: a failure verdict under fidelity drops (advisory) also
 * falls back to local rather than being believed.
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
    let fidelityDrops: VerifyFidelityDrop[] = [];
    let emptyDirs: string[] = [];
    const files = await collectProjectFiles(job.projectDir, VERIFY_COLLECT_MAX_BYTES, {
      onEnvStub: (n) => { envStubKeys = n; },
      onFidelityDrop: (drops) => { fidelityDrops = drops; },
      onEmptyDirs: (dirs) => { emptyDirs = dirs; },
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
      ...(emptyDirs.length > 0 ? { emptyDirs } : {}),
      timeoutMs,
    });
    const wakeBudgetMs = opts?.wakeBudgetMs ?? VERIFY_WAKE_BUDGET_MS;
    const startedAt = Date.now();
    const elapsed = (): number => Date.now() - startedAt;
    // REAUDIT B4: ONE total budget across wake + every POST
    // attempt. Each attempt gets only the remaining time — an
    // ambiguous-failure retry never starts a fresh full deadline.
    const totalBudgetMs = Math.min(
      verifyPostDeadlineMs(wakeBudgetMs, timeoutMs),
      typeof opts?.totalDeadlineMs === 'number' && Number.isFinite(opts.totalDeadlineMs) && opts.totalDeadlineMs > 0
        ? opts.totalDeadlineMs
        : Number.POSITIVE_INFINITY,
    );
    const remainingMs = (): number => totalBudgetMs - elapsed();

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
        timeoutMs: Math.min(10_000, Math.max(250, wakeBudgetMs - elapsed()), Math.max(250, remainingMs())),
        signal: opts?.signal, secret: cfg.secret,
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
      const waitMs = Math.min(backoffMs, wakeBudgetMs - elapsed(), remainingMs());
      if (waitMs <= 0) {
        log(`[worker-fallback] [verify-rpc] wake budget exhausted — local fallback (${job.kind})`);
        recordWorkerFailure(cfg.base, 'wake-budget-exhausted', log);
        return null;
      }
      log(`[verify-rpc] worker waking (health), retry in ${String(waitMs)}ms (${job.kind})`);
      await abortableSleep(waitMs, opts?.signal);
      backoffMs = Math.min(backoffMs * 2, 30_000);
    }

    // Phase 2: POST. Retry 502/503 wake-class (no BUSY code) inside
    // the wake budget, always with the same jobId. AUDIT2 F3: an
    // ambiguous network failure (reset/timeout after the POST may
    // have been accepted) also retries the SAME jobId a bounded
    // number of times — worker dedupe returns the original
    // execution's result instead of re-running — before any local
    // fallback can double-execute beside a still-running remote job.
    backoffMs = 2_000;
    let ambiguousRetries = 0;
    for (;;) {
      if (opts?.signal?.aborted) return null;
      // REAUDIT B4: remaining-time budget — retries share the one
      // total deadline; exhausted means local fallback, not a
      // fresh attempt clock.
      const attemptTimeoutMs = remainingMs();
      if (attemptTimeoutMs <= 0) {
        log(`[worker-fallback] [verify-rpc] total deadline (${String(totalBudgetMs)}ms) exhausted — local fallback (${job.kind})`);
        recordWorkerFailure(cfg.base, 'deadline-exceeded', log);
        return null;
      }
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
        // Undici wraps the real reason in `cause` (e.g. the redirect
        // refusal); surface it for classification below.
        const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
        if (cause instanceof Error && cause.message) networkError += `: ${cause.message}`;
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
          // AUDIT2 F1: the remote tree dropped fidelity (symlink /
          // empty dir / exec bit / secret / env stub), so it was not
          // the local project. A FAILURE verdict under those drops
          // is advisory only — never believed, never drives repair;
          // fall back to the identical local run. A success is
          // returned flagged `advisory` (non-deterministic verdict:
          // the dropped pieces might have changed it locally).
          const advisory = fidelityDrops.length > 0
            ? fidelityDrops
            : (result.envStubbed ? ['env-stub' as const] : []);
          if (advisory.length > 0) {
            result.advisory = [...advisory];
            const failureVerdict =
              result.errorCode !== 'ABORTED' &&
              (result.exitCode !== 0 || result.timedOut === true || result.errorCode !== undefined);
            if (failureVerdict) {
              log(`[worker-fallback] [verify-rpc] advisory failure (${advisory.join(',')}) — local fallback (${job.kind})`);
              return null;
            }
            // A19-M2/A06-M4: advisory success returns flagged;
            // callers must surface it and must not record a clean
            // verdict (geminiService runTscNoEmit falls back local,
            // runProjectScript labels it advisory).
            log(`[verify-rpc] advisory success (${advisory.join(',')}) (${job.kind})`);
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
      // Ambiguous POST failure (AUDIT2 F3): no response at all —
      // the job may have been accepted and may still be running.
      // Retry the same jobId (dedupe makes it the same execution)
      // instead of immediately re-running locally beside it. A
      // redirect refusal is NOT ambiguous (secret must not ride it,
      // and the job was never accepted by a worker): no retry.
      if (
        res === null &&
        !opts?.signal?.aborted &&
        !/redirect/i.test(networkError) &&
        ambiguousRetries < 2 &&
        remainingMs() > 0
      ) {
        ambiguousRetries += 1;
        log(`[verify-rpc] ambiguous POST failure (${networkError}) — retry same jobId ${String(ambiguousRetries)}/2 (${job.kind})`);
        // Sleep at most half the remaining budget: the retry
        // attempt itself must still get time inside the deadline.
        await abortableSleep(Math.min(backoffMs, 5_000, Math.max(0, remainingMs() / 2)), opts?.signal);
        backoffMs = Math.min(backoffMs * 2, 30_000);
        continue;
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
      const waitMs = Math.min(backoffMs, wakeBudgetMs - elapsed(), remainingMs());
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
