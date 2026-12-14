/**
 * Deterministic cross-file import, export, dependency, and TypeScript semantic
 * checker for generated projects (Sandpack React/TS and Vite TypeScript apps).
 *
 * Designed specifically for `projects/<session>/` workspaces where `node_modules`
 * may NOT be installed on disk (Sandpack resolves npm deps in the browser):
 *  1. Checks local relative imports (`./...`, `../...`) exist on disk.
 *  2. Checks local named/default exports match across project modules.
 *  3. Checks bare npm package imports are declared in `package.json`.
 *  4. Runs an in-process TypeScript Program (`ts.createProgram` from `ts-morph`)
 *     using workspace `node_modules` type definitions when available, catching
 *     real TS/JSX/prop/type errors while cleanly ignoring `TS2307` for
 *     packages properly declared in `package.json` but NOT installed on
 *     disk (since Sandpack installs them client-side; with no local copy
 *     there is no evidence a deep subpath like `zustand/middleware` is
 *     invalid). When the package IS installed (project or workspace
 *     node_modules), a deep subpath TS cannot resolve still surfaces, and
 *     the import loop validates it on disk (including `exports` maps).
 */
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Type-only namespace for annotations (ts.Node, ts.CompilerOptions);
// erased at compile time, loads nothing (preciseEdit.ts precedent).
import type { ts } from 'ts-morph';

/** RAM S01: ts-morph (~69 MB RSS) is loaded lazily on first checker
 * use, never at boot — chat/health/auth must not pay for it. Bare
 * specifier dynamic import only (esbuild --packages=external keeps it
 * external; a local wrapper would inline). Same cached-promise
 * pattern as preciseEdit.ts: a failed import is NOT cached, so a
 * later call retries; only a successful import is kept. Sync helpers
 * below take the loaded `ts` API as a parameter; the exported entry
 * points are async and await this loader. */
type TsApi = typeof import('ts-morph').ts;

let tsPromise: Promise<TsApi | null> | null = null;
function loadTs(): Promise<TsApi | null> {
  if (!tsPromise) {
    tsPromise = import('ts-morph').then(
      (mod) => {
        // P17 L2: a malformed/partial module must not cache undefined
        // forever — treat it as a failed load so a later call retries.
        if (!mod.ts) {
          tsPromise = null;
          return null;
        }
        return mod.ts;
      },
      () => {
        tsPromise = null;
        return null;
      },
    );
  }
  return tsPromise;
}

/** P17 M1: load-failure sentinels. A ts-morph load failure/timeout is
 * an INFRASTRUCTURE failure, never a user tsconfig/code error — the
 * entry points below return these exact strings through their error
 * channels and callers (typeGate, runTscNoEmit compile/lint) map them
 * to the existing "did not complete / retry" framing so no repair
 * round is spent editing valid code. Compare by identity/equality
 * against these exports, never by substring. */
export const TS_LOAD_FAILED =
  'ts-morph could not be loaded, so the TypeScript check could not run (infrastructure failure, not a code or tsconfig error)';
export const TS_LOAD_TIMED_OUT =
  'ts-morph load timed out, so the TypeScript check could not run (infrastructure failure, not a code or tsconfig error)';

/** P17 M2: bounded load await. The first-load import must obey the
 * caller's deadline discipline like every other awaited phase: an
 * already-expired budget never starts the load, and a load still in
 * flight at the deadline reports 'timeout' instead of hanging the
 * caller. The underlying import is NOT cancelled — it keeps running
 * and a later call shares/caches it via loadTs() — only this caller's
 * wait is bounded. */
async function loadTsWithin(deadlineMs: number): Promise<TsApi | null | 'timeout'> {
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) return 'timeout';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      loadTs(),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), remainingMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const REPO_NODE_MODULES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'node_modules');

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', '.next', 'build', '.cache']);
const CODE_EXTENSIONS = ['.tsx', '.ts', '.mts', '.cts', '.jsx', '.js', '.mjs', '.cjs'] as const;
const RESOLVE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.json', '.css', '.scss', '.svg', '.png', '.jpg', '.jpeg', '.webp'] as const;
const MAX_CHECKED_FILES = 80;
const MAX_DIAGNOSTICS = 25;

/** D-slice (2026-12-10): wall-clock budget for one in-process check —
 * 30 s, the same number as the tsc-subprocess timeout in the
 * node_modules branch of compile_applet (geminiService.ts:
 * `execFilePromise(tscBin, …, { timeout: 30000 })`). The in-process
 * checker used to have NO timeout at all, so a pathological project
 * could hold the verification phase open indefinitely. */
export const PROJECT_CHECK_TIMEOUT_MS = 30_000;

/** D-slice: render a timeout budget the way the tsc branch reports
 * its own ("tsc timed out after 30s"). */
function formatTimeoutBudget(timeoutMs: number): string {
  if (timeoutMs >= 1000) {
    const secs = timeoutMs / 1000;
    return `${Number.isInteger(secs) ? String(secs) : secs.toFixed(1)}s`;
  }
  return `${String(timeoutMs)}ms`;
}

const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'console', 'crypto', 'dgram',
  'dns', 'events', 'fs', 'http', 'http2', 'https', 'module', 'net', 'os',
  'path', 'perf_hooks', 'process', 'querystring', 'readline', 'stream',
  'string_decoder', 'timers', 'tls', 'tty', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib',
]);

const SANDPACK_IMPLICIT_PACKAGES = new Set([
  'react',
  'react-dom',
]);

export interface ProjectIssue {
  file: string;
  line?: number;
  code: string;
  message: string;
  category: 'missing-import' | 'export-mismatch' | 'unlisted-dependency' | 'type-error';
}

export interface ProjectCheckResult {
  ok: boolean;
  filesChecked: number;
  issues: ProjectIssue[];
  typeCheckRan: boolean;
  /** M14: set when the in-process type-check itself threw (so no TS
   * verdict exists). Callers must not claim TypeScript was verified
   * when this is set — `ok` is false in that case too. */
  typeCheckError?: string;
  /** D-slice (2026-12-10): set when the check hit its wall-clock
   * budget (PROJECT_CHECK_TIMEOUT_MS) before a verdict existed. The
   * check did not complete — never a pass. Callers report it with the
   * existing `timedOut` / `typeCheckError` shapes (same as the tsc
   * branch's timeout in compile_applet). */
  timedOut?: boolean;
  /** Bare npm packages the code imports but package.json does not
   * declare (and node_modules does not have) — the exact names an
   * install call needs. Empty when there is no package.json (nothing
   * declared means nothing is "unlisted"). */
  unlistedDependencies?: string[];
  /** R2-P2-S12-L4: true distinct-issue total when `issues` was capped
   * at MAX_DIAGNOSTICS (a lower bound when chunking stopped early).
   * Absent/equal to issues.length when nothing was suppressed. */
  totalIssues?: number;
  /** R2-P2-S12-L4: set when more issues exist than `issues` shows. */
  issuesTruncated?: boolean;
  /** C19-M2: declared packages not installed in the project whose
   * TS2307 was suppressed or whose types came from the workspace
   * substitute — a pass with these is advisory, never fully clean. */
  suppressedUninstalledPackages?: string[];
}

interface ExportSummary {
  hasDefault: boolean;
  hasStarExport: boolean;
  named: Set<string>;
}

interface ImportEntry {
  specifier: string;
  line: number;
  hasDefaultImport: boolean;
  hasNamespaceImport: boolean;
  namedImports: string[];
  isTypeOnly: boolean;
  /** R2-P3-S12-L4: dynamic import with a template literal — specifier
   * holds only the static prefix before the first interpolation. */
  isTemplatePrefix?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function isCodeFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower === 'sw.js' || /\.d\.(?:ts|mts|cts)$/.test(lower)) return false;
  return CODE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function isDeclarationFile(relPath: string): boolean {
  return /\.d\.(?:ts|mts|cts)$/i.test(relPath);
}

function isConfigOrToolFile(relPath: string): boolean {
  const base = path.posix.basename(relPath).toLowerCase();
  return (
    base === 'vite.config.ts' ||
    base === 'vite.config.js' ||
    base === 'tailwind.config.ts' ||
    base === 'tailwind.config.js' ||
    base === 'postcss.config.js' ||
    base === 'postcss.config.cjs' ||
    base === 'eslint.config.js' ||
    base === 'eslint.config.mjs' ||
    base === 'sw.js'
  );
}

function extractPackageRoot(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  const idx = specifier.indexOf('/');
  return idx === -1 ? specifier : specifier.slice(0, idx);
}

interface TsPathConfig {
  baseUrlRel: string; // posix relative to projectDir ('.' for project root)
  paths: Record<string, string[]>;
  projectDir: string; // for rebased absolute paths targets (R2-P2-S12-M2)
}

const VIRTUAL_ASSET_EXT_RE = /\.(?:css|scss|sass|less|styl|svg|png|jpg|jpeg|webp|gif|ico|avif|woff2?|ttf|eot|json)(?:[?#].*)?$/i;

function isStaticAssetOrStyleSpecifier(specifier: string): boolean {
  return VIRTUAL_ASSET_EXT_RE.test(specifier.trim());
}

function normalizePosixSubpath(rel: string): string {
  const norm = path.posix.normalize(rel.replace(/\\/g, '/'));
  return norm === '.' ? '.' : norm.replace(/^\/+/, '');
}

/** R2-P1-S12-M2/L2: parse one tsconfig file, returning its parsed
 * config or a first-error message naming the file. */
function parseTsConfigFile(ts: TsApi, absPath: string, projectDir: string): { config: Record<string, unknown> } | { error: string } {
  const rel = toPosix(path.relative(projectDir, absPath)) || path.basename(absPath);
  let raw: string;
  try {
    raw = fsSync.readFileSync(absPath, 'utf-8');
  } catch (err: unknown) {
    return { error: `${rel}: could not be read (${err instanceof Error ? err.message : String(err)})` };
  }
  const parsed = ts.parseConfigFileTextToJson(absPath, raw);
  if (parsed.error) {
    return { error: `${rel}: ${ts.flattenDiagnosticMessageText(parsed.error.messageText, ' ')}` };
  }
  if (!isRecord(parsed.config)) {
    return { error: `${rel}: top-level value must be a JSON object` };
  }
  return { config: parsed.config };
}

/** R2-P1-S12-M2: resolve one `extends` target to an absolute path.
 * Relative targets resolve against the extending file's directory;
 * bare package targets (e.g. `@tsconfig/node20/tsconfig.json`)
 * resolve from the project's (then the repo workspace's)
 * node_modules. Appends `.json` when the bare path has no file.
 * Null when the target cannot be resolved at all. */
function resolveExtendsTarget(fromAbs: string, target: string, projectDir: string): string | null {
  const trimmed = target.trim();
  if (!trimmed) return null;
  const candidates: string[] = [];
  if (path.isAbsolute(trimmed)) {
    // R2-P3-S12-L1: an absolute extends is a path in TS, not a package
    // name (containment is enforced by the caller, R2-P3-S12-M2).
    candidates.push(trimmed);
  } else if (trimmed.startsWith('.')) {
    candidates.push(path.resolve(path.dirname(fromAbs), trimmed));
  } else {
    candidates.push(path.resolve(projectDir, 'node_modules', trimmed));
    candidates.push(path.resolve(REPO_NODE_MODULES, trimmed));
  }
  for (const candidate of candidates) {
    try {
      if (fsSync.statSync(candidate).isFile()) return candidate;
    } catch { /* try the next candidate / the suffixes */ }
    try {
      if (fsSync.statSync(`${candidate}.json`).isFile()) return `${candidate}.json`;
    } catch { /* no match */ }
    // R2-P2-S12-M2: package-form extends (`"@tsconfig/node20"`) — TS
    // appends `/tsconfig.json`; without this the candidate is a
    // directory and a valid config false-failed as unresolvable.
    try {
      const pkgConfig = path.join(candidate, 'tsconfig.json');
      if (fsSync.statSync(pkgConfig).isFile()) return pkgConfig;
    } catch { /* no match */ }
  }
  return null;
}

/** R2-P2-S12-M2: rebase relative path-valued compilerOptions to the
 * directory of the config file that declared them (TS semantics).
 * Merged options are later interpreted relative to projectDir, so a
 * base in a subdirectory (or node_modules) contributed wrong
 * baseUrl/paths targets. Rebasing to absolute paths keeps both
 * convertCompilerOptionsFromJson and readTsPathConfig honest. A
 * config at the project root needs no rebasing (raw values kept). */
function rebaseCompilerOptions(
  opts: Record<string, unknown>,
  configDir: string,
  projectDir: string,
  inheritedBaseUrl?: string,
): Record<string, unknown> {
  const absFrom = (base: string, value: string): string =>
    path.isAbsolute(value) ? value : path.resolve(base, value);
  const rawBaseUrl = typeof opts.baseUrl === 'string' ? opts.baseUrl : undefined;
  // R2-P3-S12-L1: a child declaring `paths` but inheriting `baseUrl`
  // resolves targets against the inherited baseUrl (TS semantics), not
  // the child's directory. The inherited value is already rebased to
  // absolute unless its declaring config sat at the project root.
  const effectiveBaseUrl =
    rawBaseUrl !== undefined
      ? absFrom(configDir, rawBaseUrl)
      : inheritedBaseUrl !== undefined
        ? absFrom(projectDir, inheritedBaseUrl)
        : undefined;
  if (path.resolve(configDir) === path.resolve(projectDir) && inheritedBaseUrl === undefined) {
    return { ...opts };
  }
  const out: Record<string, unknown> = { ...opts };
  if (rawBaseUrl !== undefined) out.baseUrl = absFrom(configDir, rawBaseUrl);
  if (isRecord(opts.paths)) {
    // paths targets resolve relative to baseUrl when set, else to the
    // declaring config's directory.
    const pathsBase = effectiveBaseUrl ?? configDir;
    const rebasedPaths: Record<string, unknown> = {};
    for (const [pattern, targets] of Object.entries(opts.paths)) {
      rebasedPaths[pattern] = Array.isArray(targets)
        ? targets.map((t) => {
            if (typeof t !== 'string' || path.isAbsolute(t)) return t;
            const star = t.indexOf('*');
            if (star === -1) return path.resolve(pathsBase, t);
            const prefix = t.slice(0, star);
            // R2-P3-S12-L1: target exactly "*" has an empty prefix —
            // without the slash the wildcard glued onto the base dir.
            if (prefix === '') return `${pathsBase}/*${t.slice(star + 1)}`;
            const resolvedPrefix = path.resolve(pathsBase, prefix);
            return `${resolvedPrefix}${prefix.endsWith('/') ? '/' : ''}*${t.slice(star + 1)}`;
          })
        : targets;
    }
    out.paths = rebasedPaths;
  }
  for (const key of ['outDir', 'rootDir', 'declarationDir', 'sourceRoot', 'mapRoot', 'tsBuildInfoFile']) {
    const v = opts[key];
    if (typeof v === 'string') out[key] = absFrom(configDir, v);
  }
  for (const key of ['typeRoots', 'rootDirs']) {
    const v = opts[key];
    if (Array.isArray(v)) {
      out[key] = v.map((entry) => (typeof entry === 'string' ? absFrom(configDir, entry) : entry));
    }
  }
  return out;
}

/** R2-P1-S12-M2: load one tsconfig file plus its whole `extends`
 * chain (depth-bounded at 5 links, the same bound as the fingerprint
 * loop), merged base-then-child so the child's compilerOptions win
 * (`extends` may be a string or, since TS 5.0, an array — later bases
 * win over earlier ones). Every file reached is recorded in
 * `extraTsConfigFiles` so the fingerprint tracks it. Returns the
 * file's own parsed config as `config` (callers read `references` off
 * the root config only) plus the merged compilerOptions — or the
 * first error (missing/unparseable base, chain over the depth bound),
 * which callers surface instead of silently dropping the base. */
function loadTsConfigWithExtends(
  ts: TsApi,
  absPath: string,
  projectDir: string,
  extraTsConfigFiles: string[],
  depth: number,
): { config: Record<string, unknown>; compilerOptions: Record<string, unknown>; error?: string } {
  const emptyConfig: Record<string, unknown> = {};
  if (depth > 5) {
    return {
      config: emptyConfig,
      compilerOptions: {},
      error: `tsconfig extends chain too deep (over 5) at ${toPosix(path.relative(projectDir, absPath)) || path.basename(absPath)}`,
    };
  }
  const rel = toPosix(path.relative(projectDir, absPath)) || path.basename(absPath);
  extraTsConfigFiles.push(rel);
  const parsed = parseTsConfigFile(ts, absPath, projectDir);
  if ('error' in parsed) {
    return { config: emptyConfig, compilerOptions: {}, error: parsed.error };
  }
  const config = parsed.config;
  let merged: Record<string, unknown> = {};
  const ext = config.extends;
  // R2-P2-S12-M2: a non-string / non-string-array `extends` used to
  // silently drop the base (the Pass 1 M2 failure). Name it instead.
  if (
    ext !== undefined &&
    typeof ext !== 'string' &&
    !(Array.isArray(ext) && ext.every((e) => typeof e === 'string'))
  ) {
    return { config, compilerOptions: {}, error: `${rel}: "extends" must be a string or an array of strings` };
  }
  const bases =
    typeof ext === 'string'
      ? [ext]
      : Array.isArray(ext)
        ? (ext as string[])
        : [];
  for (const base of bases) {
    const baseAbs = resolveExtendsTarget(absPath, base, projectDir);
    if (baseAbs === null) {
      return { config, compilerOptions: {}, error: `${rel} extends '${base}', which could not be resolved` };
    }
    // R2-P2-S12-M2: containment — referenced configs were guarded by
    // isPathInside but extends targets were not, so a session tsconfig
    // could read/merge JSON outside the project. Allow only the
    // project tree and node_modules (project or workspace).
    if (!isRealPathInside(projectDir, baseAbs) && !isRealPathInside(REPO_NODE_MODULES, baseAbs)) {
      return { config, compilerOptions: {}, error: `${rel} extends '${base}', which resolves outside the project` };
    }
    const baseRes = loadTsConfigWithExtends(ts, baseAbs, projectDir, extraTsConfigFiles, depth + 1);
    if (baseRes.error !== undefined) {
      return { config, compilerOptions: {}, error: baseRes.error };
    }
    merged = { ...merged, ...baseRes.compilerOptions };
  }
  // R2-P3-S12-L1: a non-object compilerOptions (or files/include/
  // exclude/references of the wrong shape) was silently dropped, so
  // the checker ran on lenient defaults while tsc -p errored. Name it.
  if (config.compilerOptions !== undefined && !isRecord(config.compilerOptions)) {
    return { config, compilerOptions: {}, error: `${rel}: "compilerOptions" must be an object` };
  }
  for (const key of ['files', 'include', 'exclude'] as const) {
    const v = config[key];
    if (v !== undefined && !(Array.isArray(v) && v.every((e) => typeof e === 'string'))) {
      return { config, compilerOptions: {}, error: `${rel}: "${key}" must be an array of strings` };
    }
  }
  if (config.references !== undefined && !Array.isArray(config.references)) {
    return { config, compilerOptions: {}, error: `${rel}: "references" must be an array` };
  }
  const own = isRecord(config.compilerOptions) ? config.compilerOptions : {};
  const inheritedBaseUrl = typeof merged.baseUrl === 'string' ? merged.baseUrl : undefined;
  return {
    config,
    compilerOptions: {
      ...merged,
      ...rebaseCompilerOptions(own, path.dirname(absPath), projectDir, inheritedBaseUrl),
    },
  };
}

type MergedTsConfig = {
  compilerOptions: Record<string, unknown>;
  extraTsConfigFiles: string[];
  /** R2-P1-S12-M2/L2: the first extends/referenced-config problem
   * (missing/unparseable base or referenced file), if any. Callers
   * surface it as a gate failure instead of silently dropping the
   * config — a dropped `paths`/`baseUrl` otherwise becomes false
   * MISSING_IMPORT errors for every aliased import. Absent when every
   * config merged cleanly. */
  configError?: string;
};

function readMergedTsConfigJsonWithTs(ts: TsApi, projectDir: string): MergedTsConfig {
  const tsconfigPath = path.join(projectDir, 'tsconfig.json');
  if (!fsSync.existsSync(tsconfigPath)) return { compilerOptions: {}, extraTsConfigFiles: [] };
  const extraTsConfigFiles: string[] = [];
  // Root config + its `extends` chain (M2): the old code merged only
  // `references` and never looked at `extends`, so `paths`/`baseUrl`/
  // `strict` living in an extended base were silently dropped.
  const root = loadTsConfigWithExtends(ts, tsconfigPath, projectDir, extraTsConfigFiles, 0);
  if (root.error !== undefined) {
    return { compilerOptions: root.compilerOptions, extraTsConfigFiles, configError: root.error };
  }
  const baseCompilerOpts = { ...root.compilerOptions };
  // Vite 5/6 templates split compilerOptions (paths, baseUrl, jsx) into
  // tsconfig.app.json via references. R2-P2-S12-M2: references are
  // followed RECURSIVELY (a referenced config's own references count),
  // directory-form references resolve to <dir>/tsconfig.json, and a
  // missing/outside reference is a configError naming it (plus its
  // would-be path is fingerprinted) instead of a silent drop whose
  // aliases vanish into false MISSING_IMPORTs.
  const visitedRefs = new Set<string>([path.resolve(tsconfigPath)]);
  const mergeReferences = (
    config: Record<string, unknown>,
    fromDir: string,
    depth: number,
  ): string | undefined => {
    if (!Array.isArray(config.references)) return undefined;
    if (depth > 5) return 'tsconfig references chain too deep (over 5)';
    for (const ref of config.references) {
      if (!isRecord(ref) || typeof ref.path !== 'string' || !ref.path.trim()) {
        return 'tsconfig.json: each "references" entry must be an object with a string "path"';
      }
      const refRel = ref.path.trim();
      const refAbs = path.resolve(fromDir, refRel);
      let candidate: string;
      try {
        candidate = fsSync.statSync(refAbs).isDirectory()
          ? path.join(refAbs, 'tsconfig.json')
          : refAbs;
      } catch {
        // Missing: a .json path names the file itself; anything else is
        // the directory form, whose file is <dir>/tsconfig.json.
        candidate = refRel.endsWith('.json') ? refAbs : path.join(refAbs, 'tsconfig.json');
      }
      if (!isRealPathInside(projectDir, candidate)) {
        return `tsconfig reference '${refRel}' resolves outside the project`;
      }
      if (visitedRefs.has(path.resolve(candidate))) continue;
      visitedRefs.add(path.resolve(candidate));
      let isFile = false;
      try {
        isFile = fsSync.statSync(candidate).isFile();
      } catch { /* missing — reported below */ }
      if (!isFile) {
        // Fingerprint the would-be path so creating it later changes
        // the fingerprint instead of replaying this error's verdict.
        extraTsConfigFiles.push(toPosix(path.relative(projectDir, candidate)));
        return `tsconfig reference '${refRel}' could not be resolved (missing ${toPosix(path.relative(projectDir, candidate))})`;
      }
      const refRes = loadTsConfigWithExtends(ts, candidate, projectDir, extraTsConfigFiles, 0);
      if (refRes.error !== undefined) return refRes.error;
      // Root options win over referenced ones; referenced paths/baseUrl
      // fill in only when the root does not define them.
      const before = { ...baseCompilerOpts };
      Object.assign(baseCompilerOpts, refRes.compilerOptions, before);
      // R2-P3-S12-L1: an empty root paths:{}/baseUrl:"" is absent for
      // fill-in purposes — it used to block the referenced aliases.
      const rootPathsEmpty =
        !isRecord(baseCompilerOpts.paths) || Object.keys(baseCompilerOpts.paths).length === 0;
      if (rootPathsEmpty && isRecord(refRes.compilerOptions.paths)) {
        baseCompilerOpts.paths = refRes.compilerOptions.paths;
      }
      const rootBaseUrlEmpty =
        typeof baseCompilerOpts.baseUrl !== 'string' || baseCompilerOpts.baseUrl.trim() === '';
      if (rootBaseUrlEmpty && typeof refRes.compilerOptions.baseUrl === 'string') {
        baseCompilerOpts.baseUrl = refRes.compilerOptions.baseUrl;
      }
      const nestedError = mergeReferences(refRes.config, path.dirname(candidate), depth + 1);
      if (nestedError !== undefined) return nestedError;
    }
    return undefined;
  };
  const refError = mergeReferences(root.config, projectDir, 0);
  if (refError !== undefined) {
    return { compilerOptions: baseCompilerOpts, extraTsConfigFiles, configError: refError };
  }
  return { compilerOptions: baseCompilerOpts, extraTsConfigFiles };
}

/** RAM S01: async entry point — loads ts-morph on first use. With no
 * tsconfig.json there is nothing to merge, so ts-morph is not loaded
 * at all. A load failure is a named configError (gate fails honestly,
 * never a silent drop), and the root config stays fingerprinted. */
export async function readMergedTsConfigJson(
  projectDir: string,
  opts?: { deadlineMs?: number },
): Promise<MergedTsConfig> {
  if (!fsSync.existsSync(path.join(projectDir, 'tsconfig.json'))) {
    return { compilerOptions: {}, extraTsConfigFiles: [] };
  }
  const ts = await loadTsWithin(opts?.deadlineMs ?? Date.now() + PROJECT_CHECK_TIMEOUT_MS);
  if (ts === null || ts === 'timeout') {
    return {
      compilerOptions: {},
      extraTsConfigFiles: ['tsconfig.json'],
      configError: ts === 'timeout' ? TS_LOAD_TIMED_OUT : TS_LOAD_FAILED,
    };
  }
  return readMergedTsConfigJsonWithTs(ts, projectDir);
}

function isPathInside(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** R2-P3-S12-M2: containment on REAL paths — lexical checks pass an
 * in-project symlink pointing outside. Both sides are realpath'd (the
 * base itself may sit under a symlinked tmp/workspace dir); a target
 * that does not exist yet falls back to the lexical check. */
function isRealPathInside(baseDir: string, targetPath: string): boolean {
  try {
    const realBase = fsSync.realpathSync(baseDir);
    const realTarget = fsSync.realpathSync(targetPath);
    return isPathInside(realBase, realTarget);
  } catch {
    return isPathInside(baseDir, targetPath);
  }
}

function readTsPathConfig(ts: TsApi, projectDir: string): TsPathConfig {
  const { compilerOptions } = readMergedTsConfigJsonWithTs(ts, projectDir);
  const rawBaseUrl = typeof compilerOptions.baseUrl === 'string' ? compilerOptions.baseUrl.trim() : '.';
  // R2-P2-S12-M2: a rebased baseUrl (declared in a subdirectory base)
  // is absolute — express it relative to the project for alias joins.
  const baseUrlRelRaw = path.isAbsolute(rawBaseUrl)
    ? normalizePosixSubpath(toPosix(path.relative(projectDir, rawBaseUrl)) || '.')
    : normalizePosixSubpath(rawBaseUrl || '.');
  // R2-P3-S12-M2: an outside baseUrl must not aim alias resolution out
  // of the project.
  const baseUrlRel = baseUrlRelRaw.startsWith('..') ? '.' : baseUrlRelRaw;
  const paths: Record<string, string[]> = {};
  if (isRecord(compilerOptions.paths)) {
    for (const [pattern, targets] of Object.entries(compilerOptions.paths)) {
      if (Array.isArray(targets)) {
        const list = targets.filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
        if (list.length > 0) paths[pattern] = list;
      }
    }
  }
  return { baseUrlRel, paths, projectDir };
}

function resolveCandidateInSet(joined: string, allRelFilesSet: Set<string>): string | null {
  const cleaned = joined.replace(/^\/+/, '');
  if (!cleaned || cleaned.startsWith('..')) return null;

  if (allRelFilesSet.has(cleaned)) return cleaned;

  // TypeScript ESM convention: import './foo.js' -> './foo.ts' / './foo.tsx'
  if (cleaned.endsWith('.js') || cleaned.endsWith('.jsx')) {
    const stem = cleaned.replace(/\.(?:js|jsx)$/i, '');
    for (const ext of ['.ts', '.tsx', '.js', '.jsx']) {
      if (allRelFilesSet.has(stem + ext)) return stem + ext;
    }
  }

  for (const ext of RESOLVE_EXTENSIONS) {
    if (allRelFilesSet.has(cleaned + ext)) return cleaned + ext;
  }
  for (const idxExt of ['.tsx', '.ts', '.jsx', '.js']) {
    const candidate = path.posix.join(cleaned, `index${idxExt}`);
    if (allRelFilesSet.has(candidate)) return candidate;
  }
  return null;
}

function resolveRelativeTarget(
  fromRelPosix: string,
  specifier: string,
  allRelFilesSet: Set<string>,
): string | null {
  const fromDir = path.posix.dirname(fromRelPosix);
  const cleanSpec = specifier.split('?')[0].split('#')[0];
  const joined = path.posix.normalize(fromDir === '.' ? cleanSpec : path.posix.join(fromDir, cleanSpec));
  if (joined.startsWith('..')) return null;
  return resolveCandidateInSet(joined, allRelFilesSet);
}

function matchesTsPathPattern(
  specifier: string,
  pattern: string,
): { matched: true; wildcard: string } | { matched: false } {
  const starIdx = pattern.indexOf('*');
  if (starIdx === -1) {
    return specifier === pattern ? { matched: true, wildcard: '' } : { matched: false };
  }
  const prefix = pattern.slice(0, starIdx);
  const suffix = pattern.slice(starIdx + 1);
  if (specifier.length < prefix.length + suffix.length) return { matched: false };
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) return { matched: false };
  return {
    matched: true,
    wildcard: specifier.slice(prefix.length, specifier.length - suffix.length),
  };
}

/**
 * Checks whether a non-relative import matches a configured tsconfig path alias
 * (or conventional `@/` / `~/` local alias) and resolves it inside `allRelFilesSet`.
 */
function resolveLocalAliasTarget(
  specifier: string,
  tsPaths: TsPathConfig,
  allRelFilesSet: Set<string>,
): { isAlias: boolean; resolved: string | null } {
  const cleanSpec = specifier.split('?')[0].split('#')[0];
  // Check explicit tsconfig paths patterns (longest prefix first)
  const patterns = Object.keys(tsPaths.paths).sort((a, b) => b.length - a.length);
  let matchedAnyPattern = false;
  for (const pattern of patterns) {
    const match = matchesTsPathPattern(cleanSpec, pattern);
    if (!match.matched) continue;
    matchedAnyPattern = true;
    for (const targetPattern of tsPaths.paths[pattern]) {
      const substitutedRaw = targetPattern.replace('*', match.wildcard);
      // R2-P2-S12-M2: rebased paths targets are absolute; they already
      // include the declaring config's baseUrl, so join nothing.
      const substituted = substitutedRaw.replace(/^\.\//, '');
      const joined = path.isAbsolute(substitutedRaw)
        ? normalizePosixSubpath(toPosix(path.relative(tsPaths.projectDir, substitutedRaw)))
        : tsPaths.baseUrlRel === '.'
          ? path.posix.normalize(substituted)
          : path.posix.normalize(path.posix.join(tsPaths.baseUrlRel, substituted));
      if (!joined.startsWith('..')) {
        const resolved = resolveCandidateInSet(joined, allRelFilesSet);
        if (resolved) return { isAlias: true, resolved };
      }
    }
    // Slice-12 Finding 4: a matching pattern whose substitutions all
    // fail to resolve must NOT end the search — TypeScript tries each
    // matching pattern in turn (longest prefix first) and only gives up
    // once every matching pattern is exhausted. Fall through to the
    // next pattern instead of reporting a false MISSING_IMPORT.
  }
  if (matchedAnyPattern) return { isAlias: true, resolved: null };

  // Conventional Vite/TS `@/` or `~/` local alias (never a valid npm package)
  if (cleanSpec.startsWith('@/') || cleanSpec.startsWith('~/')) {
    const sub = cleanSpec.slice(2);
    for (const baseCandidate of [`src/${sub}`, sub]) {
      const resolved = resolveCandidateInSet(path.posix.normalize(baseCandidate), allRelFilesSet);
      if (resolved) return { isAlias: true, resolved };
    }
    return { isAlias: true, resolved: null };
  }

  // Direct baseUrl-relative module (e.g. `components/Button` when baseUrl is `src` or `.`)
  if (tsPaths.baseUrlRel && tsPaths.baseUrlRel !== '.') {
    const joined = path.posix.normalize(path.posix.join(tsPaths.baseUrlRel, cleanSpec));
    if (!joined.startsWith('..')) {
      const resolved = resolveCandidateInSet(joined, allRelFilesSet);
      if (resolved) return { isAlias: true, resolved };
    }
  }

  return { isAlias: false, resolved: null };
}

function parseExportsAndImports(ts: TsApi, relPosix: string, code: string): { exports: ExportSummary; imports: ImportEntry[] } {
  const scriptKind = relPosix.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : relPosix.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : relPosix.endsWith('.js') || relPosix.endsWith('.mjs') || relPosix.endsWith('.cjs')
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPosix, code, ts.ScriptTarget.Latest, true, scriptKind);

  const exports: ExportSummary = {
    hasDefault: false,
    hasStarExport: false,
    named: new Set<string>(),
  };
  const imports: ImportEntry[] = [];

  const hasExportModifier = (node: ts.Node): boolean => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  };
  const hasDefaultModifier = (node: ts.Node): boolean => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
  };

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const specifier = stmt.moduleSpecifier.text;
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      const clause = stmt.importClause;
      const namedImports: string[] = [];
      let hasDefaultImport = false;
      let hasNamespaceImport = false;
      const isTypeOnly = clause?.phaseModifier === ts.SyntaxKind.TypeKeyword;

      if (clause) {
        if (clause.name) hasDefaultImport = true;
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            hasNamespaceImport = true;
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const spec of clause.namedBindings.elements) {
              const exportedName = spec.propertyName ? spec.propertyName.text : spec.name.text;
              if (exportedName === 'default') {
                hasDefaultImport = true;
              } else {
                namedImports.push(exportedName);
              }
            }
          }
        }
      }

      imports.push({
        specifier,
        line,
        hasDefaultImport,
        hasNamespaceImport,
        namedImports,
        isTypeOnly,
      });
      continue;
    }

    if (ts.isExportAssignment(stmt)) {
      exports.hasDefault = true;
      continue;
    }

    if (ts.isExportDeclaration(stmt)) {
      if (!stmt.exportClause) {
        // export * from '...'
        exports.hasStarExport = true;
      } else if (ts.isNamespaceExport(stmt.exportClause)) {
        exports.named.add(stmt.exportClause.name.text);
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          const outName = el.name.text;
          if (outName === 'default') exports.hasDefault = true;
          else exports.named.add(outName);
        }
      }
      if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
        const reexportedNames: string[] = [];
        let reexportDefault = false;
        if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            const orig = el.propertyName ? el.propertyName.text : el.name.text;
            if (orig === 'default') reexportDefault = true;
            else reexportedNames.push(orig);
          }
        }
        imports.push({
          specifier: stmt.moduleSpecifier.text,
          line,
          hasDefaultImport: reexportDefault,
          hasNamespaceImport: !stmt.exportClause || ts.isNamespaceExport(stmt.exportClause),
          namedImports: reexportedNames,
          isTypeOnly: stmt.isTypeOnly,
        });
      }
      continue;
    }

    if (hasExportModifier(stmt)) {
      if (hasDefaultModifier(stmt)) {
        exports.hasDefault = true;
        // Slice-12 Finding 3: `export default function foo` / `export
        // default class Foo` exports ONLY the default binding — `foo`
        // is a local name, not a named export (`import { foo }` is a
        // TS2305 error). Do NOT add stmt.name to exports.named here,
        // or a genuinely broken named import is never flagged.
      } else if (ts.isModuleDeclaration(stmt)) {
        // R2-P3-S12-L4: `export namespace Foo {}` / `export module Foo {}`
        if (stmt.name && ts.isIdentifier(stmt.name)) exports.named.add(stmt.name.text);
      } else if (
        ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)
      ) {
        if (stmt.name) exports.named.add(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            exports.named.add(decl.name.text);
          } else if (ts.isObjectBindingPattern(decl.name) || ts.isArrayBindingPattern(decl.name)) {
            const collectBindings = (pat: ts.BindingPattern): void => {
              for (const el of pat.elements) {
                if (ts.isBindingElement(el)) {
                  if (ts.isIdentifier(el.name)) exports.named.add(el.name.text);
                  else collectBindings(el.name);
                }
              }
            };
            collectBindings(decl.name);
          }
        }
      }
    }
  }

  // R2-P2-S12-L6: literal dynamic-import / require specifiers were
  // invisible to the import loop (only static declarations were
  // collected), so `import('./missing')` in a JS file passed. Collect
  // them as existence-only entries (no default/named bindings to check).
  const visitDynamic = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      // R2-P3-S12-L4: member require (`module.require(...)`,
      // `require.resolve(...)`) was invisible too.
      const isRequire =
        (ts.isIdentifier(node.expression) && node.expression.text === 'require') ||
        (ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === 'require' ||
            (ts.isIdentifier(node.expression.expression) &&
              node.expression.expression.text === 'require' &&
              node.expression.name.text === 'resolve')));
      if (isDynamicImport || isRequire) {
        const arg = node.arguments[0];
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
          imports.push({
            specifier: arg.text,
            line,
            hasDefaultImport: false,
            hasNamespaceImport: true,
            namedImports: [],
            isTypeOnly: false,
          });
        } else if (ts.isTemplateExpression(arg) && arg.head.text) {
          // R2-P3-S12-L4: a template-literal dynamic import (static
          // ./pages/ prefix, interpolated tail) — record the prefix
          // so the import loop can check the directory/package.
          imports.push({
            specifier: arg.head.text,
            line,
            hasDefaultImport: false,
            hasNamespaceImport: true,
            namedImports: [],
            isTypeOnly: false,
            isTemplatePrefix: true,
          });
        }
      }
    }
    ts.forEachChild(node, visitDynamic);
  };
  visitDynamic(sf);

  return { exports, imports };
}

/** R2-P1-S12-M3: does a bare-package deep subpath resolve inside an
 * installed package dir? Mirrors Node resolution loosely: the exact
 * file, the file with a code/asset extension, or a directory index.
 * A subpath escaping the package (`..` segments) never resolves. */
const APPLICABLE_EXPORT_CONDITIONS = new Set([
  'import', 'require', 'default', 'browser', 'production', 'module',
]);

function bareSubpathResolvesOnDisk(
  pkgDir: string,
  subpath: string,
  pkgJsonCache?: Map<string, unknown>,
): boolean {
  if (subpath.split('/').includes('..')) return false;
  // R2-P3-S12-M3: parsed package.json is cached per check run — the
  // import loop re-read/re-parsed it for every deep import.
  let pkgJson: unknown;
  if (pkgJsonCache?.has(pkgDir)) {
    pkgJson = pkgJsonCache.get(pkgDir);
  } else {
    try {
      pkgJson = JSON.parse(fsSync.readFileSync(path.join(pkgDir, 'package.json'), 'utf-8')) as unknown;
    } catch {
      pkgJson = null;
    }
    pkgJsonCache?.set(pkgDir, pkgJson);
  }
  const exportsField = isRecord(pkgJson) ? pkgJson.exports : undefined;
  if (exportsField !== undefined) {
    // R2-P3-S12-L6: an `exports` map is AUTHORITATIVE. The old code
    // only ever added resolutions and fell back to literal files, so
    // a null-blocked, types-only, node-only, or missing-target
    // subpath passed because a file happened to sit there. Node
    // semantics: exact key wins; else the most specific pattern
    // (longest prefix, then longest key); a match with a null/missing
    // target is a definitive non-resolution; no match is blocked.
    const wanted = `./${subpath}`;
    const targetExists = (target: unknown, wildcard: string): boolean => {
      if (target === null) return false;
      if (typeof target === 'string') {
        const substituted = target.replace('*', wildcard);
        if (!substituted.startsWith('./')) return false;
        const abs = path.resolve(pkgDir, substituted);
        if (!isPathInside(pkgDir, abs)) return false;
        try {
          return fsSync.statSync(abs).isFile();
        } catch {
          return false;
        }
      }
      if (Array.isArray(target)) return target.some((t) => targetExists(t, wildcard));
      if (isRecord(target)) {
        // Condition object: the FIRST applicable condition in object
        // order wins (Node); `types`/`node`/`development` never count
        // as runtime resolution for this browser-target gate.
        for (const [condition, value] of Object.entries(target)) {
          if (!APPLICABLE_EXPORT_CONDITIONS.has(condition)) continue;
          return targetExists(value, wildcard);
        }
        return false;
      }
      return false;
    };
    if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
      return false; // root-only sugar export: every subpath is blocked
    }
    if (isRecord(exportsField)) {
      const dotKeys = Object.keys(exportsField).filter((k) => k.startsWith('.'));
      if (dotKeys.length === 0) return false; // condition-object sugar: root only
      if (Object.prototype.hasOwnProperty.call(exportsField, wanted)) {
        return targetExists(exportsField[wanted], '');
      }
      // Deprecated folder mapping "./features/": "./dist/features/"
      for (const key of dotKeys) {
        if (key.endsWith('/') && wanted.startsWith(key)) {
          const target = exportsField[key];
          if (typeof target === 'string' && target.endsWith('/')) {
            return targetExists(`${target}${wanted.slice(key.length)}`, '');
          }
          return false;
        }
      }
      const patterns = dotKeys
        .filter((k) => k.includes('*'))
        .map((key) => {
          const star = key.indexOf('*');
          return { key, prefix: key.slice(0, star), suffix: key.slice(star + 1) };
        })
        .filter(
          (ptn) =>
            wanted.length >= ptn.prefix.length + ptn.suffix.length &&
            wanted.startsWith(ptn.prefix) &&
            wanted.endsWith(ptn.suffix),
        )
        .sort((a, b) => b.prefix.length - a.prefix.length || b.key.length - a.key.length);
      if (patterns.length > 0) {
        const best = patterns[0];
        return targetExists(
          exportsField[best.key],
          wanted.slice(best.prefix.length, wanted.length - best.suffix.length),
        );
      }
      return false;
    }
    return false;
  }
  const base = path.join(pkgDir, ...subpath.split('/'));
  try {
    if (fsSync.statSync(base).isFile()) return true;
  } catch { /* not an exact file — try extensions / index */ }
  for (const ext of ['.js', '.mjs', '.cjs', '.json', '.ts', '.tsx', '.jsx', '.css']) {
    try {
      if (fsSync.statSync(base + ext).isFile()) return true;
    } catch { /* try the next candidate */ }
  }
  for (const ext of ['.js', '.mjs', '.cjs', '.json', '.ts', '.tsx', '.jsx']) {
    try {
      if (fsSync.statSync(path.join(base, `index${ext}`)).isFile()) return true;
    } catch { /* try the next candidate */ }
  }
  return false;
}

function readDeclaredPackages(pkgRaw: string): {
  hasPkgJson: boolean;
  declared: Set<string>;
  /** R2-P3-S12-L4: the package's own name (self-referencing imports). */
  ownName?: string;
  /** R2-P2-S12-L5: set when package.json exists but cannot be parsed —
   * indistinguishable from "absent" before, which turned off declared-
   * dep suppression and emitted a wall of false missing-imports
   * without ever naming the actual fault. */
  parseError?: string;
} {
  const declared = new Set<string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(pkgRaw);
  } catch (err: unknown) {
    return {
      hasPkgJson: false,
      declared,
      parseError: `package.json could not be parsed (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (!isRecord(parsed)) {
    return { hasPkgJson: false, declared, parseError: 'package.json: top-level value must be a JSON object' };
  }
  const ownName = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined;
  // R2-P3-S12-L4: a non-object dependency section was silently
  // ignored (declared set empty, unlisted-dep wall, no named fault).
  const shapeErrors: string[] = [];
  // R2-P2-S12-L5: optionalDependencies count as declared too.
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const rec = parsed[section];
    if (rec === undefined) continue;
    if (!isRecord(rec)) {
      shapeErrors.push(`package.json: "${section}" must be an object`);
      continue;
    }
    for (const pkg of Object.keys(rec)) {
      declared.add(pkg);
    }
  }
  // R2-P3-S12-L4: bundled dependencies (array form) are declared.
  for (const section of ['bundleDependencies', 'bundledDependencies']) {
    const rec = parsed[section];
    if (rec === undefined) continue;
    if (!Array.isArray(rec) || !rec.every((e) => typeof e === 'string')) {
      shapeErrors.push(`package.json: "${section}" must be an array of strings`);
      continue;
    }
    for (const pkg of rec as string[]) declared.add(pkg);
  }
  return {
    hasPkgJson: true,
    declared,
    ...(ownName !== undefined ? { ownName } : {}),
    ...(shapeErrors.length > 0 ? { parseError: shapeErrors.join('; ') } : {}),
  };
}

const VIRTUAL_VITE_AMBIENT_DTS = `
interface ImportMetaEnv {
  readonly BASE_URL: string;
  readonly MODE: string;
  readonly DEV: boolean;
  readonly PROD: boolean;
  readonly SSR: boolean;
  readonly [key: string]: string | boolean | undefined;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
declare module '*.css' {
  const classes: Record<string, string>;
  export default classes;
}
declare module '*.scss' {
  const classes: Record<string, string>;
  export default classes;
}
declare module '*.sass' {
  const classes: Record<string, string>;
  export default classes;
}
declare module '*.less' {
  const classes: Record<string, string>;
  export default classes;
}
declare module '*.styl' {
  const classes: Record<string, string>;
  export default classes;
}
declare module '*.svg' {
  const src: string;
  export default src;
}
declare module '*.png' {
  const src: string;
  export default src;
}
declare module '*.jpg' {
  const src: string;
  export default src;
}
declare module '*.jpeg' {
  const src: string;
  export default src;
}
declare module '*.webp' {
  const src: string;
  export default src;
}
declare module '*.gif' {
  const src: string;
  export default src;
}
declare module '*.ico' {
  const src: string;
  export default src;
}
declare module '*.avif' {
  const src: string;
  export default src;
}
declare module '*.woff' {
  const src: string;
  export default src;
}
declare module '*.woff2' {
  const src: string;
  export default src;
}
declare module '*.ttf' {
  const src: string;
  export default src;
}
declare module '*.eot' {
  const src: string;
  export default src;
}
`;

function loadCompilerOptions(ts: TsApi, projectDir: string): ts.CompilerOptions {
  const defaults: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    allowJs: true,
    checkJs: false,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    resolveJsonModule: true,
    skipLibCheck: true,
    noEmit: true,
    isolatedModules: true,
    strict: false,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
  };

  try {
    const { compilerOptions: rawOpts } = readMergedTsConfigJsonWithTs(ts, projectDir);
    if (Object.keys(rawOpts).length === 0) return defaults;
    const converted = ts.convertCompilerOptionsFromJson(rawOpts, projectDir);
    if (converted.errors.length > 0) return defaults;
    const merged: ts.CompilerOptions = {
      ...defaults,
      ...converted.options,
      noEmit: true,
      skipLibCheck: true,
    };
    // Avoid failing on tsconfig `"types": ["vite/client"]` when node_modules is absent
    if (Array.isArray(merged.types) && !fsSync.existsSync(path.join(projectDir, 'node_modules'))) {
      delete merged.types;
    }
    // R2-P3-S12-M2: path-valued options must not aim the in-process
    // program outside the session (paths/baseUrl/typeRoots/rootDirs
    // escaping via ../ loaded other sessions' files; diagnostics in
    // the importing file then named outside literal types). Keep only
    // targets inside the project or a node_modules tree.
    const insideAllowed = (abs: string): boolean =>
      isPathInside(projectDir, abs) ||
      isPathInside(path.join(projectDir, 'node_modules'), abs) ||
      isPathInside(REPO_NODE_MODULES, abs);
    if (typeof merged.baseUrl === 'string' && !insideAllowed(path.resolve(projectDir, merged.baseUrl))) {
      delete merged.baseUrl;
    }
    if (merged.paths) {
      const base = typeof merged.baseUrl === 'string' ? path.resolve(projectDir, merged.baseUrl) : projectDir;
      const cleanPaths: Record<string, string[]> = {};
      for (const [pattern, targets] of Object.entries(merged.paths)) {
        const kept = (targets as string[]).filter((t) => {
          const prefix = t.split('*')[0];
          return insideAllowed(path.resolve(base, prefix || '.'));
        });
        if (kept.length > 0) cleanPaths[pattern] = kept;
      }
      merged.paths = cleanPaths;
    }
    for (const key of ['typeRoots', 'rootDirs'] as const) {
      const v = merged[key];
      if (Array.isArray(v)) {
        merged[key] = v.filter((entry) => insideAllowed(path.resolve(projectDir, entry)));
      }
    }
    if (Array.isArray(merged.types)) {
      // `types` entries are package names; a path-like entry escaping
      // via ../ is not a type package.
      merged.types = merged.types.filter(
        (t) => !t.startsWith('.') && !path.isAbsolute(t) && !t.split('/').includes('..'),
      );
    }
    return merged;
  } catch {
    return defaults;
  }
}

/**
 * F4 (shop post-merge type gate): strict tsconfig parse check.
 * loadCompilerOptions above silently falls back to strict:false defaults
 * when the session tsconfig.json fails to parse/convert — a gate MUST
 * treat that as a failure, not a fallback, so a malformed tsconfig can
 * never hide type errors behind lenient defaults. Returns the first
 * parse/convert error message, or null when there is no tsconfig.json
 * or it parses cleanly.
 * R2-P1-S12-M2/L2: the check covers the whole MERGED config — the
 * `extends` chain and every referenced config. A missing/unparseable
 * base, or a malformed tsconfig.app.json, fails the gate with its own
 * message instead of silently dropping the aliases it carries.
 */
function getTsconfigParseErrorWithTs(ts: TsApi, projectDir: string): string | null {
  const tsconfigPath = path.join(projectDir, 'tsconfig.json');
  if (!fsSync.existsSync(tsconfigPath)) return null;
  let raw: string;
  try {
    raw = fsSync.readFileSync(tsconfigPath, 'utf-8');
  } catch (err: unknown) {
    return `tsconfig.json could not be read: ${err instanceof Error ? err.message : String(err)}`;
  }
  const parsed = ts.parseConfigFileTextToJson(tsconfigPath, raw);
  if (parsed.error) {
    return `tsconfig.json: ${ts.flattenDiagnosticMessageText(parsed.error.messageText, ' ')}`;
  }
  if (!isRecord(parsed.config)) {
    return 'tsconfig.json: top-level value must be a JSON object';
  }
  const { compilerOptions, configError } = readMergedTsConfigJsonWithTs(ts, projectDir);
  if (configError !== undefined) return configError;
  const converted = ts.convertCompilerOptionsFromJson(compilerOptions, projectDir);
  if (converted.errors.length > 0) {
    return `tsconfig.json: ${converted.errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, ' ')).join('; ')}`;
  }
  return null;
}

/** R2-P3-S12-M2: the tsc `-p` branch follows a session tsconfig whose
 * extends/files/include/paths point outside the session, compiling
 * (and printing diagnostics from) outside files. Report the first
 * outside input so callers refuse to run tsc instead. Extends and
 * references containment is already enforced by the merged-config
 * loader (realpath); this covers files/include and path-valued
 * compilerOptions in the root + every merged config. */
function findTsconfigOutsideInputsWithTs(ts: TsApi, projectDir: string): string | null {
  const resolvedDir = path.resolve(projectDir);
  const { extraTsConfigFiles, configError } = readMergedTsConfigJsonWithTs(ts, resolvedDir);
  if (configError !== undefined) return configError;
  const insideAllowed = (abs: string): boolean =>
    isRealPathInside(resolvedDir, abs) || isRealPathInside(REPO_NODE_MODULES, abs);
  for (const rel of extraTsConfigFiles) {
    const abs = path.join(resolvedDir, rel);
    const parsed = parseTsConfigFile(ts, abs, resolvedDir);
    if ('error' in parsed) return parsed.error;
    const config = parsed.config;
    for (const key of ['files', 'include'] as const) {
      const entries = config[key];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries as string[]) {
        const staticPart = entry.split('*')[0];
        const target = path.resolve(path.dirname(abs), staticPart || '.');
        if (!insideAllowed(target)) {
          return `${rel}: "${key}" entry '${entry}' resolves outside the project`;
        }
      }
    }
    const opts = isRecord(config.compilerOptions) ? config.compilerOptions : {};
    const baseUrlAbs =
      typeof opts.baseUrl === 'string' ? path.resolve(path.dirname(abs), opts.baseUrl) : path.dirname(abs);
    if (typeof opts.baseUrl === 'string' && !insideAllowed(baseUrlAbs)) {
      return `${rel}: "baseUrl" resolves outside the project`;
    }
    if (isRecord(opts.paths)) {
      for (const targets of Object.values(opts.paths)) {
        if (!Array.isArray(targets)) continue;
        for (const t of targets) {
          if (typeof t !== 'string') continue;
          const target = path.resolve(baseUrlAbs, t.split('*')[0] || '.');
          if (!insideAllowed(target)) {
            return `${rel}: "paths" target '${t}' resolves outside the project`;
          }
        }
      }
    }
    for (const key of ['typeRoots', 'rootDirs'] as const) {
      const entries = opts[key];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (typeof entry !== 'string') continue;
        if (!insideAllowed(path.resolve(path.dirname(abs), entry))) {
          return `${rel}: "${key}" entry '${entry}' resolves outside the project`;
        }
      }
    }
  }
  return null;
}

/** RAM S01: async entry point — no tsconfig.json means no parse error
 * and no ts-morph load. A load failure is reported as the error (the
 * gate fails honestly instead of falling back to lenient defaults). */
export async function getTsconfigParseError(
  projectDir: string,
  opts?: { deadlineMs?: number },
): Promise<string | null> {
  if (!fsSync.existsSync(path.join(projectDir, 'tsconfig.json'))) return null;
  const ts = await loadTsWithin(opts?.deadlineMs ?? Date.now() + PROJECT_CHECK_TIMEOUT_MS);
  if (ts === null) return TS_LOAD_FAILED;
  if (ts === 'timeout') return TS_LOAD_TIMED_OUT;
  return getTsconfigParseErrorWithTs(ts, projectDir);
}

/** RAM S01: async entry point — no tsconfig.json means no outside
 * inputs and no ts-morph load. A load failure refuses the tsc run
 * (returned as the outside-input message) rather than letting an
 * unchecked tsconfig aim tsc outside the session. */
export async function findTsconfigOutsideInputs(
  projectDir: string,
  opts?: { deadlineMs?: number },
): Promise<string | null> {
  if (!fsSync.existsSync(path.join(path.resolve(projectDir), 'tsconfig.json'))) return null;
  const ts = await loadTsWithin(opts?.deadlineMs ?? Date.now() + PROJECT_CHECK_TIMEOUT_MS);
  if (ts === null) return TS_LOAD_FAILED;
  if (ts === 'timeout') return TS_LOAD_TIMED_OUT;
  return findTsconfigOutsideInputsWithTs(ts, projectDir);
}

/**
 * F4 (shop type gate): directory holding the REAL typescript package's
 * standard-library .d.ts files, resolved via that compiler's own
 * default-lib location. ts-morph 28's bundled compiler resolves its
 * default lib to `@ts-morph/common/dist/lib.*.full.d.ts` — a file that
 * package does NOT ship — so a program created from it loads NO
 * standard library and every global (Error, console, setTimeout, ...)
 * is a spurious TS2304/TS2584. The raw `typescript` package (a direct
 * repo dependency) resolves to `@typescript/old/lib/` under TS 6,
 * which does ship the libs. Cached; null when the package cannot be
 * resolved (callers fall back to the previous behaviour).
 */
let cachedRawTypeScriptLibDir: string | null | undefined;
function rawTypeScriptLibDir(): string | null {
  if (cachedRawTypeScriptLibDir !== undefined) return cachedRawTypeScriptLibDir;
  try {
    const req = createRequire(import.meta.url);
    const rawTs = req('typescript') as {
      createCompilerHost: (opts: ts.CompilerOptions) => ts.CompilerHost;
    };
    cachedRawTypeScriptLibDir = path.dirname(rawTs.createCompilerHost({}).getDefaultLibFileName({}));
  } catch {
    cachedRawTypeScriptLibDir = null;
  }
  return cachedRawTypeScriptLibDir;
}

/** R2-P2-S12-L4: shared issue collector — dedupe BEFORE the cap and
 * count the true distinct total, across the import loop and every
 * type-check chunk (per-chunk capping used to let duplicates crowd
 * out distinct issues, and briefs reported the cap as the total). */
interface IssueCollector {
  seen: Set<string>;
  issues: ProjectIssue[];
  total: number;
}
const MAX_COLLECTOR_SEEN_KEYS = 5000;
function pushCollected(collector: IssueCollector, issue: ProjectIssue): void {
  const key = `${issue.file}:${String(issue.line ?? 0)}:${issue.code}:${issue.message}`;
  if (collector.seen.has(key)) return;
  // R2-P3-S12-L3: bound the dedupe set — past the cap, count without
  // retaining every distinct diagnostic key for the whole check.
  if (collector.seen.size < MAX_COLLECTOR_SEEN_KEYS) collector.seen.add(key);
  collector.total++;
  if (collector.issues.length < MAX_DIAGNOSTICS) collector.issues.push(issue);
}

function runInProcessTypeCheck(
  ts: TsApi,
  projectDir: string,
  codeFilesAbs: string[],
  declaredDeps: Set<string>,
  allRelFilesSet: Set<string>,
  tsPaths: TsPathConfig,
  collector: IssueCollector,
  opts?: {
    suppressAllBare2307?: boolean;
    /** R2-P3-S12-M4: ambient declaration files rooted in every chunk. */
    declarationFilesAbs?: string[];
    /** R2-P3-S12-M4/L4: module names declared via `declare module`. */
    ambientModuleNames?: Set<string>;
    /** C19-M2: shared across chunks. */
    suppressedUninstalled?: Set<string>;
  },
): void {
  const tsFilesAbs = codeFilesAbs.filter((f) => /\.(?:ts|tsx|mts|cts)$/i.test(f));
  if (tsFilesAbs.length === 0) return;

  const options = loadCompilerOptions(ts, projectDir);
  const host = ts.createCompilerHost(options, true);
  const projectHasNodeModules = fsSync.existsSync(path.join(projectDir, 'node_modules'));
  const cwdNodeModules = path.resolve(process.cwd(), 'node_modules');
  const workspaceNodeModules = fsSync.existsSync(REPO_NODE_MODULES) ? REPO_NODE_MODULES : cwdNodeModules;
  const workspaceTsLibDir = path.join(workspaceNodeModules, 'typescript', 'lib');

  const virtualEnvAbs = path.join(projectDir, '__nexus_vite_env__.d.ts');
  const origFileExists = host.fileExists.bind(host);
  const origGetSourceFile = host.getSourceFile.bind(host);
  const origReadFile = host.readFile?.bind(host);
  // R2-P3-S12-M2: the program may only open files inside the project,
  // a node_modules tree (project/workspace/cwd — type resolution), or
  // the TypeScript lib dir. A relative import or alias escaping the
  // session (../other-session/...) resolves to nothing instead of
  // loading outside files whose types leak into diagnostics.
  const allowedRoots = [
    projectDir,
    path.join(projectDir, 'node_modules'),
    workspaceNodeModules,
    cwdNodeModules,
    workspaceTsLibDir,
    ...(rawTypeScriptLibDir() ? [rawTypeScriptLibDir() as string] : []),
  ];
  const realAllowedRoots = allowedRoots.map((root) => {
    try {
      return fsSync.realpathSync(root);
    } catch {
      return path.resolve(root);
    }
  });
  const allowedFileCache = new Map<string, boolean>();
  const isAllowedFile = (fileName: string): boolean => {
    const abs = path.resolve(fileName);
    if (abs === path.resolve(virtualEnvAbs)) return true;
    const cached = allowedFileCache.get(abs);
    if (cached !== undefined) return cached;
    let allowed = false;
    if (
      allowedRoots.some((root) => isPathInside(root, abs)) ||
      realAllowedRoots.some((root) => isPathInside(root, abs))
    ) {
      // Lexically inside — a symlinked file/dir may still escape.
      try {
        const real = fsSync.realpathSync(abs);
        allowed = realAllowedRoots.some((root) => isPathInside(root, real));
      } catch {
        allowed = true; // does not exist; lexical verdict stands
      }
    }
    allowedFileCache.set(abs, allowed);
    return allowed;
  };

  host.fileExists = (fileName) => {
    if (path.resolve(fileName) === path.resolve(virtualEnvAbs)) return true;
    if (!isAllowedFile(fileName)) return false;
    return origFileExists(fileName);
  };
  if (origReadFile) {
    host.readFile = (fileName) => (isAllowedFile(fileName) ? origReadFile(fileName) : undefined);
  }
  host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
    if (path.resolve(fileName) === path.resolve(virtualEnvAbs)) {
      return ts.createSourceFile(fileName, VIRTUAL_VITE_AMBIENT_DTS, languageVersionOrOptions);
    }
    if (!isAllowedFile(fileName)) return undefined;
    return origGetSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
  };

  const origGetDefaultLibFileName = host.getDefaultLibFileName.bind(host);
  host.getDefaultLibFileName = (opts) => {
    const baseName = path.basename(origGetDefaultLibFileName(opts));
    const localLib = path.join(projectDir, 'node_modules', 'typescript', 'lib', baseName);
    if (fsSync.existsSync(localLib)) return localLib;
    const wsLib = path.join(workspaceTsLibDir, baseName);
    if (fsSync.existsSync(wsLib)) return wsLib;
    const origLib = origGetDefaultLibFileName(opts);
    if (fsSync.existsSync(origLib)) return origLib;
    // F4: ts-morph 28's bundled compiler resolves its default lib to
    // @ts-morph/common/dist/lib.*.full.d.ts, which that package does
    // not ship — without this step the program loads NO standard
    // library and every global is a spurious TS2304/TS2584. Fall back
    // to the real typescript package's lib dir (see rawTypeScriptLibDir).
    const rawLibDir = rawTypeScriptLibDir();
    if (rawLibDir) {
      const rawLib = path.join(rawLibDir, baseName);
      if (fsSync.existsSync(rawLib)) return rawLib;
    }
    return origLib;
  };
  // F4: getDefaultLibLocation is computed INDEPENDENTLY of
  // getDefaultLibFileName — it does NOT follow the override above
  // (verified: overriding the file name alone still leaves the
  // location at @ts-morph/common/dist and every global a spurious
  // TS2304/TS2584). Point it at the directory of the resolved
  // default-lib file so `lib` entries resolve against real files.
  if (host.getDefaultLibLocation) {
    host.getDefaultLibLocation = () => path.dirname(host.getDefaultLibFileName(options));
  }

  const origGetDirectories = host.getDirectories?.bind(host);
  const origResolveModuleNameLiterals = host.resolveModuleNameLiterals?.bind(host);

  const lookupDirs: string[] = [];
  if (projectHasNodeModules) lookupDirs.push(path.join(projectDir, 'node_modules'));
  if (fsSync.existsSync(workspaceNodeModules)) lookupDirs.push(workspaceNodeModules);
  if (cwdNodeModules !== workspaceNodeModules && fsSync.existsSync(cwdNodeModules)) {
    lookupDirs.push(cwdNodeModules);
  }

  host.resolveModuleNameLiterals = (
    moduleLiterals,
    containingFile,
    redirectedReference,
    compilerOpts,
    containingSourceFile,
    reusedNames,
  ) => {
    const origResolved = origResolveModuleNameLiterals
      ? origResolveModuleNameLiterals(
          moduleLiterals,
          containingFile,
          redirectedReference,
          compilerOpts,
          containingSourceFile,
          reusedNames,
        )
      : undefined;

    return moduleLiterals.map((literal, idx) => {
      const existing = origResolved?.[idx];
      if (existing?.resolvedModule) {
        // R2-P3-S12-M2: never hand the program an outside file.
        return isAllowedFile(existing.resolvedModule.resolvedFileName)
          ? existing
          : { resolvedModule: undefined };
      }

      const modName = literal.text;
      // Resolve local `@/` / tsconfig path aliases if tsconfig didn't already map them
      if (!modName.startsWith('.') && !modName.startsWith('/')) {
        const aliasHit = resolveLocalAliasTarget(modName, tsPaths, allRelFilesSet);
        if (aliasHit.isAlias && aliasHit.resolved) {
          const absTarget = path.join(projectDir, aliasHit.resolved);
          const ext = path.posix.extname(aliasHit.resolved).toLowerCase();
          const extension = ext === '.tsx'
            ? ts.Extension.Tsx
            : ext === '.ts'
              ? ts.Extension.Ts
              : ext === '.jsx'
                ? ts.Extension.Jsx
                : ext === '.json'
                  ? ts.Extension.Json
                  : ts.Extension.Js;
          if (CODE_EXTENSIONS.includes(ext as (typeof CODE_EXTENSIONS)[number]) || ext === '.json') {
            return {
              resolvedModule: {
                resolvedFileName: absTarget,
                extension,
                isExternalLibraryImport: false,
              },
            };
          }
        }
      }

      const direct = ts.resolveModuleName(modName, containingFile, compilerOpts, host);
      if (direct.resolvedModule && isAllowedFile(direct.resolvedModule.resolvedFileName)) return direct;

      // Fallback to workspace node_modules for installed packages/types (e.g. react, @types/react, lucide-react)
      if (!modName.startsWith('.') && !modName.startsWith('/')) {
        for (const nmDir of lookupDirs) {
          const syntheticRoot = path.join(path.dirname(nmDir), '__synthetic__.ts');
          const wsRes = ts.resolveModuleName(modName, syntheticRoot, compilerOpts, host);
          if (wsRes.resolvedModule && isAllowedFile(wsRes.resolvedModule.resolvedFileName)) {
            // C19-M2: types substituted from OUTSIDE the project for a
            // declared-but-uninstalled package = advisory pass.
            const pkgRoot = extractPackageRoot(modName);
            const projectNm = path.join(projectDir, 'node_modules');
            if (nmDir !== projectNm && declaredDeps.has(pkgRoot) &&
              !fsSync.existsSync(path.join(projectNm, ...pkgRoot.split('/')))) {
              opts?.suppressedUninstalled?.add(pkgRoot);
            }
            return wsRes;
          }
        }
      }
      return direct;
    });
  };
  if (origGetDirectories) {
    host.getDirectories = (dir) => origGetDirectories(dir);
  }

  // R2-P3-S12-M4: ambient .d.ts/.d.mts/.d.cts are rooted in every
  // chunk — imported by nobody by convention, their global/module
  // declarations were invisible and correct code false-failed.
  const declarationRoots = (opts?.declarationFilesAbs ?? []).filter(
    (f) => !tsFilesAbs.includes(f) && isAllowedFile(f),
  );
  const rootNames = [...tsFilesAbs, ...declarationRoots, virtualEnvAbs];
  const program = ts.createProgram(rootNames, options, host);
  const rawDiagnostics = [
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];

  for (const diag of rawDiagnostics) {
    if (!diag.file) continue;
    const fileAbs = path.resolve(diag.file.fileName);
    if (fileAbs === path.resolve(virtualEnvAbs)) continue;
    const rel = toPosix(path.relative(projectDir, fileAbs));
    if (rel.startsWith('..') || rel.includes('node_modules/')) continue;

    const msg = ts.flattenDiagnosticMessageText(diag.messageText, '\n');

    // Ignore missing external module errors ONLY when the package IS declared
    // in package.json (Sandpack installs declared npm dependencies in browser),
    // or when importing an existing static asset / CSS file via Vite ambient rules.
    if (diag.code === 2307 || diag.code === 2688) {
      const m = msg.match(/Cannot find (?:module|type definition file for) '([^']+)'/);
      if (m) {
        const spec = m[1];
        if (spec === 'vite/client' || spec === 'vite') continue;
        // R2-P3-S12-L4: non-package specifiers (virtual:, cloudflare:,
        // bun:, ~icons/, #imports, protocol-relative) are provided by
        // the bundler/runtime, not npm — never a missing module here.
        if (
          spec.startsWith('//') ||
          spec.startsWith('#') ||
          spec.startsWith('~icons/') ||
          /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec) ||
          (opts?.ambientModuleNames?.has(spec) ?? false)
        ) {
          continue;
        }
        if (isStaticAssetOrStyleSpecifier(spec)) {
          if (spec.startsWith('./') || spec.startsWith('../')) {
            if (resolveRelativeTarget(rel, spec, allRelFilesSet)) continue;
          } else {
            const aliasHit = resolveLocalAliasTarget(spec, tsPaths, allRelFilesSet);
            if (aliasHit.resolved) continue;
          }
        }
        if (spec.startsWith('/')) {
          // R2-P2-S12-L6: Vite-style absolute specifiers resolve
          // against the project root / public dir — suppress TS2307
          // when the target exists there (the import loop flags it
          // when it does not).
          const absRel = spec.slice(1).split('?')[0].split('#')[0];
          if (
            resolveCandidateInSet(absRel, allRelFilesSet) ||
            resolveCandidateInSet(`public/${absRel}`, allRelFilesSet)
          ) {
            continue;
          }
        }
        if (!spec.startsWith('.') && !spec.startsWith('/')) {
          const aliasHit = resolveLocalAliasTarget(spec, tsPaths, allRelFilesSet);
          if (!aliasHit.isAlias) {
            const pkgRoot = extractPackageRoot(spec);
            if (opts?.suppressAllBare2307) {
              if (declaredDeps.has(pkgRoot)) opts?.suppressedUninstalled?.add(pkgRoot);
              continue;
            }
            if (declaredDeps.has(pkgRoot) || SANDPACK_IMPLICIT_PACKAGES.has(pkgRoot)) {
              // R2-P2-S12-M1 + R2-P3-S12-M1: a declared package that
              // is NOT installed IN THE PROJECT cannot be judged
              // locally — Sandpack installs the declared version in
              // the browser. The repo workspace's copy is a different,
              // unrelated version, so its presence is not evidence
              // about the session's deep subpaths. When the package
              // IS installed in the project, a TS2307 on a deep
              // subpath stands — including css subpaths, unless the
              // asset actually resolves on disk (TS cannot resolve
              // css even when present).
              const projectPkgDir = path.join(projectDir, 'node_modules', ...pkgRoot.split('/'));
              const installedInProject = projectHasNodeModules && fsSync.existsSync(projectPkgDir);
              const subpath = spec === pkgRoot ? '' : spec.slice(pkgRoot.length + 1);
              const cleanSubpath = subpath.split('?')[0].split('#')[0];
              if (
                !installedInProject ||
                subpath === '' ||
                (isStaticAssetOrStyleSpecifier(spec) &&
                  cleanSubpath !== '' &&
                  bareSubpathResolvesOnDisk(projectPkgDir, cleanSubpath))
              ) {
                // C19-M2: suppressed because not installed locally.
                if (!installedInProject && declaredDeps.has(pkgRoot)) {
                  opts?.suppressedUninstalled?.add(pkgRoot);
                }
                continue;
              }
            }
          }
        }
      }
    }

    // Ignore JSX runtime missing error when @types/react isn't installed locally on disk
    if (diag.code === 2875 || (diag.code === 7026 && msg.includes('jsx-runtime'))) {
      continue;
    }

    const pos = diag.start !== undefined ? diag.file.getLineAndCharacterOfPosition(diag.start) : null;
    const line = pos ? pos.line + 1 : undefined;
    // R2-P2-S12-L4: no per-chunk cap break — pushCollected dedupes
    // first, counts the true total, and caps only what is stored.
    pushCollected(collector, {
      file: rel,
      ...(line !== undefined ? { line } : {}),
      code: `TS${String(diag.code)}`,
      message: msg.split('\n')[0].slice(0, 220),
      category: diag.code === 2307 ? 'missing-import' : 'type-error',
    });
  }
}

/**
 * M9: per-turn type-check result cache. checkProjectImportsAndTypes is
 * called up to three times per build turn (compile_applet, lint_applet,
 * Sandpack verify) over identical files, and the in-process TS program
 * is the expensive part. Cache keyed by project dir + the mtime/size of
 * every walked file (code AND non-code — import resolution targets
 * assets too, so the fingerprint must see them; Slice-12 Finding 1)
 * plus package.json/tsconfig.json, so a repeat call with unchanged
 * files returns the same result without re-running the program. Any
 * edit changes the fingerprint and re-runs the check.
 * Exported clear function is for tests.
 */
interface ProjectCheckCacheEntry {
  fingerprint: string;
  result: ProjectCheckResult;
}
/** Audit #5: the cache is BOUNDED — a 32-entry capped FIFO (oldest
 * inserted entry evicted first). It used to grow for the server's
 * lifetime with no eviction. Audit #2 F6: this is NOT a true LRU — a
 * cache hit never refreshes recency, so the name says FIFO, not LRU. */
const PROJECT_CHECK_CACHE_MAX_ENTRIES = 32;
const projectCheckCache = new Map<string, ProjectCheckCacheEntry>();
/** R2-P2-S12-L7: in-flight checks keyed by dir+timeout — concurrent
 * calls (gate + compile racing) share one walk/program instead of
 * duplicating the synchronous stall. Generation guards the cache
 * store: an invalidation mid-check must not let the stale run
 * re-cache its verdict. */
const projectCheckInFlight = new Map<string, Promise<ProjectCheckResult>>();
/** RAM S10 (R05 U3): FIFO cap — one entry per dir ever invalidated
 * used to accumulate for the process lifetime. Eviction only loses
 * the invalidation guard for a dir not invalidated recently (a check
 * in flight across 1,000 other invalidations could re-cache; the
 * fingerprint still gates serving that verdict). */
export const PROJECT_CHECK_GENERATIONS_MAX_ENTRIES = 1000;
const projectCheckGenerations = new Map<string, number>();

/** RAM S10 (R05 U13): the retained fingerprint is only ever compared
 * for equality, so store its sha256 (64 chars) instead of the raw
 * joined per-file list. */
function hashRetainedFingerprint(fingerprint: string): string {
  return createHash('sha256').update(fingerprint).digest('hex');
}

/** Test-only: generations-map size + one dir's generation. */
export function projectCheckGenerationsCountForTests(): number {
  return projectCheckGenerations.size;
}
export function projectCheckGenerationForTests(dir: string): number {
  return projectCheckGenerations.get(path.resolve(dir)) ?? 0;
}

/** Test-only: the retained fingerprint for a dir (sha256 hex), or null. */
export function projectCheckCacheFingerprintForTests(dir: string): string | null {
  return projectCheckCache.get(path.resolve(dir))?.fingerprint ?? null;
}
/** R2-P3-S12-L2: clearProjectCheckCache used to wipe the generations
 * map, so a run started at generation 0 repopulated the cleared cache. */
let projectCheckClearGeneration = 0;

/** R2-P2-S12-L7: cached results are never handed out by reference —
 * a caller mutating issues/unlistedDependencies would corrupt every
 * later caller's verdict. */
function cloneProjectCheckResult(result: ProjectCheckResult): ProjectCheckResult {
  return {
    ...result,
    issues: result.issues.map((issue) => ({ ...issue })),
    ...(result.unlistedDependencies !== undefined
      ? { unlistedDependencies: [...result.unlistedDependencies] }
      : {}),
    ...(result.suppressedUninstalledPackages !== undefined
      ? { suppressedUninstalledPackages: [...result.suppressedUninstalledPackages] }
      : {}),
  };
}

export function clearProjectCheckCache(): void {
  projectCheckCache.clear();
  projectCheckInFlight.clear();
  projectCheckClearGeneration++;
}

/** BVF compile (plan §3 step 3a): drop one session dir's cached
 * verdict after a verified install changed its node_modules. The
 * cache is keyed by the resolved dir, so resolve here to match.
 * Targeted — never call the global clear in production (it would
 * evict other sessions' entries). */
export function invalidateProjectCheckCache(dir: string): void {
  const resolved = path.resolve(dir);
  projectCheckCache.delete(resolved);
  const nextGeneration = (projectCheckGenerations.get(resolved) ?? 0) + 1;
  // Delete first so a re-invalidated dir refreshes its FIFO position.
  projectCheckGenerations.delete(resolved);
  projectCheckGenerations.set(resolved, nextGeneration);
  while (projectCheckGenerations.size > PROJECT_CHECK_GENERATIONS_MAX_ENTRIES) {
    const oldest = projectCheckGenerations.keys().next().value;
    if (oldest === undefined) break;
    projectCheckGenerations.delete(oldest);
  }
  for (const key of [...projectCheckInFlight.keys()]) {
    if (key.startsWith(`${resolved}\n`)) projectCheckInFlight.delete(key);
  }
}

/** BVF compile (plan §3 step 3b): read the installed version of one
 * top-level node_modules entry for the fingerprint inventory.
 * Returns '?' when the version cannot be read (missing/unparseable
 * package.json) — still a stable inventory token. */
function installedPackageVersion(entryDir: string): string {
  try {
    const raw = fsSync.readFileSync(path.join(entryDir, 'package.json'), 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (isRecord(parsed)) {
      const version = typeof parsed.version === 'string' ? parsed.version : '?';
      // R2-P3-S12-L2: name@version alone missed same-version patches
      // (edited types/exports/main). Hash package.json itself and
      // stat the declared entry files.
      const pkgHash = createHash('sha256').update(raw).digest('hex').slice(0, 12);
      const entryStats: string[] = [];
      for (const key of ['types', 'typings', 'main', 'module'] as const) {
        const entry = parsed[key];
        if (typeof entry !== 'string' || !entry) continue;
        try {
          const st = fsSync.statSync(path.resolve(entryDir, entry));
          entryStats.push(`${key}:${String(st.mtimeMs)}:${String(st.size)}:${contentHashIfSmall(path.resolve(entryDir, entry)) ?? ''}`);
        } catch {
          entryStats.push(`${key}:missing`);
        }
      }
      return `${version}#${pkgHash}#${entryStats.join(',')}`;
    }
  } catch { /* fall through */ }
  return '?';
}

/** R2-P1-S12-L1: content hash for fingerprinting. Files at or below
 * 1 MiB hash by content — a same-size rewrite inside one millisecond
 * must still invalidate the cached verdict, which mtime/size alone
 * cannot see. Larger files return null and the caller falls back to
 * mtime/size (hashing a multi-MB asset on every check costs more than
 * it saves). Exported for the tsc branch's fingerprint
 * (geminiService.ts). */
export const FINGERPRINT_CONTENT_HASH_MAX_BYTES = 1_048_576;
export function contentHashIfSmall(absPath: string): string | null {
  try {
    const st = fsSync.statSync(absPath);
    if (!st.isFile() || st.size > FINGERPRINT_CONTENT_HASH_MAX_BYTES) return null;
    return createHash('sha256').update(fsSync.readFileSync(absPath)).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

/** R2-P2-S12-M3: total content-hash budget per fingerprint — hashing
 * every file up to 1 MiB with no bound stalled the event loop past
 * the 30 s check budget on large sessions. Past the cap, files fall
 * back to mtime/size (still change-sensitive, just not same-ms). */
export const FINGERPRINT_TOTAL_HASH_MAX_BYTES = 4 * 1024 * 1024; // C14-M2 (was 32MB sync)

async function fingerprintProjectFiles(
  ts: TsApi,
  resolvedDir: string,
  relFiles: string[],
  deadlineMs?: number,
): Promise<string | null> {
  let hashedBytes = 0;
  let hashCapped = false;
  // C14-M2: async ranged reads + periodic yields — up to 32MB of sync
  // IO+SHA-256 used to stall every concurrent request/health check.
  const hashWithBudget = async (abs: string): Promise<string | null> => {
    try {
      const st = await fs.stat(abs);
      if (!st.isFile()) return null;
      // C19-L5: files >1MiB hash in chunks within the total budget
      // instead of falling back to mtime/size blind.
      if (hashedBytes + st.size > FINGERPRINT_TOTAL_HASH_MAX_BYTES) {
        hashCapped = true;
        return null;
      }
      hashedBytes += st.size;
      if (st.size <= FINGERPRINT_CONTENT_HASH_MAX_BYTES) {
        const buf = await fs.readFile(abs);
        return createHash('sha256').update(buf).digest('hex').slice(0, 16);
      }
      // C14-M2 + C19-L5: async ranged reads with periodic yields.
      const handle = await fs.open(abs, 'r');
      try {
        const hash = createHash('sha256');
        const buf = Buffer.alloc(64 * 1024);
        let position = 0;
        let chunks = 0;
        for (;;) {
          const { bytesRead } = await handle.read(buf, 0, buf.length, position);
          if (bytesRead <= 0) break;
          hash.update(buf.subarray(0, bytesRead));
          position += bytesRead;
          chunks += 1;
          if (chunks % 16 === 0) await new Promise((resolve) => { setImmediate(resolve); });
        }
        return hash.digest('hex').slice(0, 16);
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  };
  const maybeYield = async (n: number): Promise<void> => {
    if (n % 16 === 0) await new Promise((resolve) => { setImmediate(resolve); });
  };
  const parts: string[] = [];
  const seen = new Set<string>();
  let visitedFiles = 0;
  for (const rel of [...relFiles, 'package.json', 'tsconfig.json', 'tsconfig.app.json']) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    // R2-P2-S12-M3: the deadline is enforced INSIDE the fingerprint,
    // not just before it — bail to a timeout verdict (null) instead
    // of hashing past the budget.
    if (deadlineMs !== undefined && ++visitedFiles % 8 === 0 && Date.now() > deadlineMs) {
      return null;
    }
    await maybeYield(visitedFiles);
    const abs = path.join(resolvedDir, rel);
    // R2-P1-S12-L1: mtime/size alone replays a stale verdict when a
    // file is rewritten with identical size inside the same
    // millisecond — content-hash small files so a same-size rewrite
    // still invalidates.
    const hash = await hashWithBudget(abs);
    if (hash !== null) {
      parts.push(`${rel}:sha256:${hash}`);
      continue;
    }
    try {
      const st = fsSync.statSync(abs);
      parts.push(`${rel}:${String(st.mtimeMs)}:${String(st.ctimeMs)}:${String(st.ino)}:${String(st.size)}`); // C19-L5
    } catch {
      parts.push(`${rel}:missing`);
    }
  }
  // Audit #5 (H7/M9 staleness): the old fingerprint ignored dependency
  // inputs, so installing @types between checks reused the stale
  // verdict. Include the lockfile mtime/size, the sorted name@version
  // list from the lockfile (so a same-mtime content change still
  // invalidates), node_modules/.package-lock.json, and every tsconfig
  // reached via `extends`.
  for (const rel of ['package-lock.json', 'node_modules/.package-lock.json']) {
    // R2-P2-S12-L1: content-hash the lockfiles when small — mtime/size
    // alone missed a same-size/same-ms rewrite.
    const lockHash = await hashWithBudget(path.join(resolvedDir, rel));
    if (lockHash !== null) {
      parts.push(`${rel}:sha256:${lockHash}`);
      continue;
    }
    try {
      const st = fsSync.statSync(path.join(resolvedDir, rel));
      parts.push(`${rel}:${String(st.mtimeMs)}:${String(st.ctimeMs)}:${String(st.ino)}:${String(st.size)}`); // C19-L5
    } catch {
      parts.push(`${rel}:missing`);
    }
  }
  try {
    // R2-P3-S12-M3: never JSON.parse an unbounded lockfile on the
    // event-loop thread; past the cap the content hash/mtime above
    // still fingerprints it.
    const lockPath = path.join(resolvedDir, 'package-lock.json');
    if (fsSync.statSync(lockPath).size > 4 * 1024 * 1024) throw new Error('lockfile too large to parse');
    if (deadlineMs !== undefined && Date.now() > deadlineMs) return null;
    const lock = JSON.parse(fsSync.readFileSync(lockPath, 'utf-8')) as unknown;
    const versions: string[] = [];
    if (typeof lock === 'object' && lock !== null && !Array.isArray(lock)) {
      const packages = (lock as Record<string, unknown>).packages;
      if (typeof packages === 'object' && packages !== null && !Array.isArray(packages)) {
        for (const [key, entry] of Object.entries(packages as Record<string, unknown>)) {
          if (key.startsWith('node_modules/') && typeof entry === 'object' && entry !== null && typeof (entry as Record<string, unknown>).version === 'string') {
            versions.push(`${key.slice('node_modules/'.length)}@${String((entry as Record<string, unknown>).version)}`);
          }
        }
      } else {
        const deps = (lock as Record<string, unknown>).dependencies;
        if (typeof deps === 'object' && deps !== null && !Array.isArray(deps)) {
          for (const [name, entry] of Object.entries(deps as Record<string, unknown>)) {
            if (typeof entry === 'object' && entry !== null && typeof (entry as Record<string, unknown>).version === 'string') {
              versions.push(`${name}@${String((entry as Record<string, unknown>).version)}`);
            }
          }
        }
      }
    }
    versions.sort();
    // R2-P1-S12-L1: hash the FULL sorted list instead of truncating
    // at 500 — a change past the 500th entry was invisible to the
    // fingerprint (same shape as the tsc branch's lockversions hash).
    parts.push(`lockversions:${createHash('sha256').update(versions.join(',')).digest('hex').slice(0, 16)}`);
  } catch {
    parts.push('lockversions:missing');
  }
  // BVF compile (plan §3 step 3b): close the fingerprint blind spot —
  // the old fingerprint never inventoried node_modules contents, only
  // node_modules/.package-lock.json, so an install that changed
  // node_modules without touching a lockfile replayed the stale
  // verdict. Include a sorted inventory of top-level
  // node_modules/<name>@<version> entries (scoped packages expanded
  // to @scope/name@version), bounded like the lockversions list.
  try {
    const nmDir = path.join(resolvedDir, 'node_modules');
    const entries = fsSync.readdirSync(nmDir, { withFileTypes: true });
    const installed: string[] = [];
    // R2-P2-S12-L1: symlinked package entries (pnpm-style) count too —
    // Dirent.isDirectory() is false for symlinks, so they were
    // invisible to the inventory. Version reads follow the link.
    const isDirEntry = (e: import('node:fs').Dirent, abs: string): boolean => {
      if (e.isDirectory()) return true;
      if (!e.isSymbolicLink()) return false;
      try {
        return fsSync.statSync(abs).isDirectory();
      } catch {
        return false;
      }
    };
    let inventoried = 0;
    for (const entry of entries) {
      // R2-P3-S12-M3: deadline inside the inventory loop.
      if (deadlineMs !== undefined && ++inventoried % 64 === 0 && Date.now() > deadlineMs) return null;
      if (entry.name.startsWith('.')) continue;
      if (!isDirEntry(entry, path.join(nmDir, entry.name))) continue;
      if (entry.name.startsWith('@')) {
        try {
          const scoped = fsSync.readdirSync(path.join(nmDir, entry.name), { withFileTypes: true });
          for (const sub of scoped) {
            if (!isDirEntry(sub, path.join(nmDir, entry.name, sub.name))) continue;
            installed.push(`${entry.name}/${sub.name}@${installedPackageVersion(path.join(nmDir, entry.name, sub.name))}`);
          }
        } catch { /* unreadable scope — skip it */ }
        continue;
      }
      installed.push(`${entry.name}@${installedPackageVersion(path.join(nmDir, entry.name))}`);
    }
    installed.sort();
    // R2-P1-S12-L1: hash the full inventory instead of truncating at
    // 500 (see lockversions above).
    parts.push(`node_modules:${createHash('sha256').update(installed.join(',')).digest('hex').slice(0, 16)}`);
  } catch {
    parts.push('node_modules:missing');
  }
  // C19-L5: bounded transitive .d.ts inventory under node_modules —
  // an edited nested type file must invalidate the cached verdict.
  try {
    const nmRoot = path.join(resolvedDir, 'node_modules');
    const dtsTokens: string[] = [];
    const stack: Array<{ dir: string; depth: number }> = [{ dir: nmRoot, depth: 0 }];
    let seenEntries = 0;
    while (stack.length > 0 && seenEntries < 20000 && dtsTokens.length < 2000) {
      if (deadlineMs !== undefined && seenEntries % 256 === 0 && Date.now() > deadlineMs) return null;
      const { dir, depth } = stack.pop() as { dir: string; depth: number };
      let entries: import('node:fs').Dirent[] = [];
      try { entries = fsSync.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        seenEntries += 1;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < 5) stack.push({ dir: abs, depth: depth + 1 });
        } else if (entry.isFile() && /\.d\.(?:ts|mts|cts)$/i.test(entry.name)) {
          try {
            const st = fsSync.statSync(abs);
            dtsTokens.push(`${path.relative(nmRoot, abs)}:${String(st.size)}:${String(st.mtimeMs)}:${contentHashIfSmall(abs) ?? ''}`);
          } catch { /* skip */ }
        }
      }
    }
    dtsTokens.sort();
    parts.push(`dts:${createHash('sha256').update(dtsTokens.join(',')).digest('hex').slice(0, 16)}:${String(dtsTokens.length)}`);
  } catch {
    parts.push('dts:missing');
  }
  // R2-P3-S12-L2: fingerprint the include/files/types spec itself —
  // outside-include inputs are contained (M2), but a spec change must
  // still invalidate. Merged config content is hashed via the
  // extraTsConfigFiles the caller passes in relFiles.
  try {
    const merged = readMergedTsConfigJsonWithTs(ts, resolvedDir);
    parts.push(
      `tsconfig-spec:${createHash('sha256')
        .update(JSON.stringify({
          baseUrl: merged.compilerOptions.baseUrl ?? null,
          paths: merged.compilerOptions.paths ?? null,
          types: merged.compilerOptions.types ?? null,
          typeRoots: merged.compilerOptions.typeRoots ?? null,
          extra: merged.extraTsConfigFiles,
        }))
        .digest('hex')
        .slice(0, 16)}`,
    );
  } catch {
    parts.push('tsconfig-spec:missing');
  }
  let tsconfigPath = path.join(resolvedDir, 'tsconfig.json');
  for (let depth = 0; depth < 5; depth++) {
    if (deadlineMs !== undefined && Date.now() > deadlineMs) return null;
    let extendsTarget: string | undefined;
    try {
      const parsed = JSON.parse(fsSync.readFileSync(tsconfigPath, 'utf-8')) as unknown;
      if (typeof parsed === 'object' && parsed !== null && typeof (parsed as Record<string, unknown>).extends === 'string') {
        extendsTarget = (parsed as Record<string, unknown>).extends as string;
      }
    } catch { break; }
    if (!extendsTarget) break;
    const targetAbs = path.resolve(path.dirname(tsconfigPath), extendsTarget);
    const extendsHash = hashWithBudget(targetAbs);
    if (extendsHash !== null) {
      parts.push(`tsconfig-extends:${targetAbs}:sha256:${extendsHash}`);
    } else {
      try {
        const st = fsSync.statSync(targetAbs);
        parts.push(`tsconfig-extends:${targetAbs}:${String(st.mtimeMs)}:${String(st.size)}`);
      } catch {
        parts.push(`tsconfig-extends:${targetAbs}:missing`);
        break;
      }
    }
    tsconfigPath = targetAbs;
  }
  if (hashCapped) parts.push('hashcap:1');
  if (deadlineMs !== undefined && Date.now() > deadlineMs) return null;
  return parts.join('|');
}

function setProjectCheckCache(key: string, entry: ProjectCheckCacheEntry): void {
  if (!projectCheckCache.has(key) && projectCheckCache.size >= PROJECT_CHECK_CACHE_MAX_ENTRIES) {
    const oldest = projectCheckCache.keys().next().value;
    if (oldest !== undefined) projectCheckCache.delete(oldest);
  }
  projectCheckCache.set(key, { ...entry, fingerprint: hashRetainedFingerprint(entry.fingerprint) });
}

/**
 * F4 audit fix 2 (2026-12-06): does a session hold any TypeScript code
 * files the gate can type-check? The gate is a TYPE gate — it exists to
 * catch TS errors (live shop session: 25 TS errors) — and the in-process
 * type-check itself returns [] with zero .ts/.tsx files, so on a
 * plain-JS session the gate could only ever fire on the
 * import/export/unlisted-dependency categories, which plain-JS sessions
 * never saw before F4 (compile_applet short-circuits with zero
 * .ts/.tsx; preview was HTTP/DOM/JS-syntax only). A .js file importing
 * a bare package provided via CDN/importmap, or a dangling relative
 * import in a never-loaded file, hard-failed verification and burned
 * repair rounds. So the gate skips (passes) sessions with no .ts/.tsx
 * code files. Mirrors the checker's own file selection: same ignored
 * dirs, same .d.ts / config-tool exclusions (a session whose only .ts
 * file is vite.config.ts is still a plain-JS session for the gate).
 * Uncapped walk, stops at the first hit — the checker's 80-file cap
 * must not hide a .ts file sitting past it.
 */
export async function hasTypeScriptCodeFiles(
  projectDir: string,
  opts?: { maxEntries?: number; deadlineMs?: number },
): Promise<boolean> {
  const resolvedDir = path.resolve(projectDir);
  // R2-P2-S12-M3: bounded like hasScoreableJsTsFiles — the old walk
  // was uncapped and deadline-free, so a huge plain-JS/asset tree was
  // walked in full before the checker (and its budget) even started.
  // Bound/deadline hit without a verdict returns TRUE (unknown): the
  // gate then runs the checker, whose own deadline produces an honest
  // timeout, instead of silently skipping verification as "plain JS".
  const maxEntries = opts?.maxEntries ?? 20_000;
  const deadlineMs = opts?.deadlineMs ?? Date.now() + PROJECT_CHECK_TIMEOUT_MS;
  const realRoot = await fs.realpath(resolvedDir).catch(() => resolvedDir);
  let visited = 0;
  let boundHit = false;
  // R2-P3-S12-M5: cycle guard is the ANCESTOR chain, not a global
  // once-per-real-dir set — an alias prefix to an already-walked dir
  // must still be walked under its own prefix.
  const walk = async (dir: string, ancestors: ReadonlySet<string>): Promise<boolean> => {
    let realDir: string;
    try {
      realDir = await fs.realpath(dir);
    } catch {
      return false;
    }
    if (ancestors.has(realDir)) return false;
    const nextAncestors = new Set(ancestors).add(realDir);
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (++visited > maxEntries || (visited % 256 === 0 && Date.now() > deadlineMs)) {
        boundHit = true;
        return false;
      }
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        const st = await fs.stat(abs).catch(() => null);
        if (!st) continue;
        isDir = st.isDirectory();
        isFile = st.isFile();
        const real = await fs.realpath(abs).catch(() => null);
        // R2-P3-S12-M2: symlinked FILES escaping the project count
        // for nothing here either.
        if (!real || !isPathInside(realRoot, real)) continue;
      }
      if (isDir) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (await walk(abs, nextAncestors)) return true;
        if (boundHit) return false;
      } else if (isFile) {
        const rel = toPosix(path.relative(resolvedDir, abs));
        if (!isCodeFile(rel) || isConfigOrToolFile(rel)) continue;
        const lower = rel.toLowerCase();
        if (/\.(?:ts|tsx|mts|cts)$/.test(lower)) return true;
      }
    }
    return false;
  };
  const found = await walk(resolvedDir, new Set());
  return found || boundHit;
}

/**
 * Validate cross-file imports, named/default exports, declared dependencies, and
 * TypeScript semantics inside a session project directory.
 *
 * D-slice (2026-12-10): `opts.timeoutMs` (default
 * PROJECT_CHECK_TIMEOUT_MS, 30 s) bounds the check. The deadline is
 * enforced at every awaited phase boundary and — critically — before
 * the synchronous `ts.createProgram` phase starts: a program already
 * running cannot be pre-empted on this thread, so a check that already
 * spent its budget never starts the expensive program. A timeout
 * returns `{ ok: false, timedOut: true, typeCheckError }` (never a
 * pass) and is never cached, so a retry re-runs the check.
 */
export async function checkProjectImportsAndTypes(
  projectDir: string,
  opts?: { timeoutMs?: number },
): Promise<ProjectCheckResult> {
  // R2-P2-S12-L7: concurrent calls for the same dir+budget share one
  // run; each caller still gets its own copy of the result.
  const key = `${path.resolve(projectDir)}\n${String(opts?.timeoutMs ?? PROJECT_CHECK_TIMEOUT_MS)}`;
  const joinStartedAt = Date.now();
  const existing = projectCheckInFlight.get(key);
  if (existing) {
    // R2-P3-S12-L2: a joiner arriving after files changed mid-check
    // must not receive the pre-change verdict. Wait for the shared
    // run, then re-enter: unchanged files hit the fingerprint cache,
    // changed files re-check.
    await existing.catch(() => undefined);
    if (projectCheckInFlight.get(key) === existing) projectCheckInFlight.delete(key);
    const budget = opts?.timeoutMs ?? PROJECT_CHECK_TIMEOUT_MS;
    const remaining = budget - (Date.now() - joinStartedAt);
    if (remaining <= 0) {
      return { ok: false, filesChecked: 0, issues: [], typeCheckRan: false, typeCheckError: `TypeScript check timed out after ${formatTimeoutBudget(budget)}`, timedOut: true, unlistedDependencies: [] };
    }
    return checkProjectImportsAndTypes(projectDir, { ...opts, timeoutMs: remaining });
  }
  const run = checkProjectImportsAndTypesInner(projectDir, opts);
  projectCheckInFlight.set(key, run);
  try {
    return cloneProjectCheckResult(await run);
  } finally {
    if (projectCheckInFlight.get(key) === run) projectCheckInFlight.delete(key);
  }
}

async function checkProjectImportsAndTypesInner(
  projectDir: string,
  opts?: { timeoutMs?: number },
): Promise<ProjectCheckResult> {
  const timeoutMs = opts?.timeoutMs ?? PROJECT_CHECK_TIMEOUT_MS;
  const generationAtStart = projectCheckGenerations.get(path.resolve(projectDir)) ?? 0;
  const clearGenerationAtStart = projectCheckClearGeneration;
  const deadlineMs = Date.now() + timeoutMs;
  // Auditor fix (round 2 pass 1): a deadline hit AFTER issues were
  // collected (import validation / earlier type-check chunks) must
  // carry those issues — discarding them made the gate brief falsely
  // assert "no type/import issue was found" and the repair loop
  // ignored real deterministic errors.
  const timedOutResult = (
    filesChecked: number,
    collectedIssues: ProjectIssue[] = [],
    collectedUnlisted: string[] = [],
    collectedTotal?: number,
  ): ProjectCheckResult => ({
    ok: false,
    filesChecked,
    issues: collectedIssues,
    typeCheckRan: false,
    typeCheckError: `TypeScript check timed out after ${formatTimeoutBudget(timeoutMs)}`,
    timedOut: true,
    unlistedDependencies: collectedUnlisted,
    ...(collectedTotal !== undefined
      ? { totalIssues: collectedTotal, issuesTruncated: collectedTotal > collectedIssues.length }
      : {}),
  });
  const resolvedDir = path.resolve(projectDir);
  const allRelFiles: string[] = [];

  // R2-P1-S12-L3: the walk is an awaited phase but the D-slice
  // deadline was first consulted only AFTER it (and after the
  // fingerprint's synchronous statSync pass), so a huge asset tree
  // could spend the whole 30 s budget before any deadline test. Check
  // the deadline inside the walk (every 256 entries) and bail out
  // with a timeout verdict instead of walking forever.
  let walkTimedOut = false;
  let walkBoundHit = false;
  let walkVisited = 0;
  const WALK_MAX_ENTRIES = 20_000;
  // A19-L7: alias-diamond dirs are listed once per real dir; later
  // prefixes remap the cached relative file list instead of re-walking.
  const walkedRealDirs = new Map<string, string[]>();
  const walkRealRoot = await fs.realpath(resolvedDir).catch(() => resolvedDir);
  // R2-P3-S12-M5: ancestor-chain cycle guard (not global once-per-
  // real-dir) so alias prefixes mirror the file list; the entry bound
  // keeps alias blow-up inside the deadline verdict.
  const walk = async (dir: string, prefix: string, ancestors: ReadonlySet<string>): Promise<void> => {
    if (walkTimedOut || walkBoundHit) return;
    const realDir = await fs.realpath(dir).catch(() => null);
    if (realDir === null || ancestors.has(realDir)) return;
    // C19-L6: an alias into an ignored tree (node_modules/dist/…)
    // under another name is still ignored — never expanded to the
    // entry bound. (Project root itself exempt: prefix ''.)
    if (prefix && realDir !== walkRealRoot) {
      const relReal = path.relative(walkRealRoot, realDir);
      if (relReal && !relReal.startsWith('..') &&
        relReal.split(path.sep).some((seg) => IGNORED_DIRS.has(seg))) return;
    }
    // C19-L6: cache key includes the ancestor chain — a listing
    // gathered while a cycle subdir was blocked must not replay
    // where that subdir is reachable.
    const cacheKey = `${realDir}\n${[...ancestors].sort().join('\n')}`;
    const cached = walkedRealDirs.get(cacheKey);
    if (cached) {
      // B19-M3: expanded cached entries count against the walk cap.
      for (const rel of cached) {
        ++walkVisited;
        if (walkVisited > WALK_MAX_ENTRIES) { walkBoundHit = true; return; }
        if (walkVisited % 256 === 0 && Date.now() > deadlineMs) { walkTimedOut = true; return; }
        allRelFiles.push(prefix ? `${prefix}/${rel}` : rel);
      }
      return;
    }
    const filesBefore = allRelFiles.length;
    const nextAncestors = new Set(ancestors).add(realDir);
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      ++walkVisited;
      if (walkVisited > WALK_MAX_ENTRIES) { walkBoundHit = true; return; }
      if (walkVisited % 256 === 0 && Date.now() > deadlineMs) {
        walkTimedOut = true;
        return;
      }
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        const st = await fs.stat(abs).catch(() => null);
        if (!st) continue;
        isDir = st.isDirectory();
        isFile = st.isFile();
        // R2-P3-S12-M2: symlinked files escaping the project were
        // listed/read/rooted under their inside path, leaking outside
        // diagnostics. Containment applies to files too.
        const real = await fs.realpath(abs).catch(() => null);
        if (!real || !isPathInside(walkRealRoot, real)) continue;
      }
      if (isDir && IGNORED_DIRS.has(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isDir) {
        await walk(abs, rel, nextAncestors);
      } else if (isFile) {
        allRelFiles.push(rel);
      }
      if (walkTimedOut || walkBoundHit) return;
    }
    if (!walkTimedOut && !walkBoundHit) {
      const mine = allRelFiles.slice(filesBefore).map((rel) => prefix && rel.startsWith(`${prefix}/`) ? rel.slice(prefix.length + 1) : rel);
      walkedRealDirs.set(cacheKey, mine);
    }
  };

  await walk(resolvedDir, '', new Set());
  if (walkBoundHit) {
    return { ok: false, filesChecked: 0, issues: [], typeCheckRan: false, typeCheckError: `TypeScript check stopped: project walk exceeded ${String(WALK_MAX_ENTRIES)} entries (bounded partial verdict — tree too large to verify)`, timedOut: true, unlistedDependencies: [] };
  }
  if (walkTimedOut) {
    // R2-P2-S12-M3: filesChecked reports what was actually checked —
    // a walk timeout checked nothing yet.
    return timedOutResult(0);
  }
  // R2-P1-S12-M1: the old code stopped at 80 code files and reported
  // ok: true with a `truncated` flag no caller ever read — a project
  // with 81+ code files passed as "verified" while alphabetically-late
  // files were never checked. The cap is gone: EVERY code file is
  // import/export-validated, and the in-process type check runs in
  // MAX_CHECKED_FILES-sized program chunks below, so no single
  // ts.createProgram grows without bound. `truncated` is removed from
  // the result — there is no longer a partial check to flag.
  const codeRelFiles = allRelFiles.filter((f) => isCodeFile(f) && !isConfigOrToolFile(f));
  if (codeRelFiles.length === 0) {
    return { ok: true, filesChecked: 0, issues: [], typeCheckRan: false, unlistedDependencies: [] };
  }

  // RAM S01: first checker use loads ts-morph (~69 MB RSS, ~1-2 s).
  // P17 M2: an already-expired budget never starts the load, and the
  // load wait is bounded by the same deadline. A load failure is a
  // no-verdict crash result (M14 semantics), not a pass, and is never
  // cached.
  if (Date.now() > deadlineMs) return timedOutResult(0);
  const ts = await loadTsWithin(deadlineMs);
  if (ts === 'timeout') return timedOutResult(0);
  if (ts === null) {
    return {
      ok: false,
      filesChecked: 0,
      issues: [],
      typeCheckRan: false,
      typeCheckError: TS_LOAD_FAILED,
      unlistedDependencies: [],
    };
  }

  // M9: share one result across compile_applet / lint_applet /
  // Sandpack-check in the same turn when nothing changed.
  // Slice-12 Finding 1: the fingerprint used to cover code files only,
  // so creating/deleting an imported asset (./logo.svg, ./styles.css,
  // ./data.json) — or editing a referenced tsconfig such as
  // tsconfig.node.json — left the fingerprint identical and re-verify
  // replayed the stale verdict. Fingerprint the full walked file set
  // plus every tsconfig merged in by readMergedTsConfigJson.
  // R2-P1-S12-L3: test the deadline BEFORE the fingerprint's
  // synchronous statSync pass — a check already past its budget must
  // not spend more of it stat-ing files to build a cache key.
  if (Date.now() > deadlineMs) return timedOutResult(0);
  const mergedConfig = readMergedTsConfigJsonWithTs(ts, resolvedDir);
  const { extraTsConfigFiles } = mergedConfig;
  let { configError } = mergedConfig;
  // R2-P2-S12-L2: invalid compilerOptions VALUES (target:"bogus",
  // strict:"yes", malformed paths) used to bypass every checker path
  // except the type gate — loadCompilerOptions silently fell back to
  // non-strict defaults. Fold conversion errors into configError so
  // compile/lint/preview/Sandpack all fail the same way the gate does.
  if (configError === undefined && Object.keys(mergedConfig.compilerOptions).length > 0) {
    const converted = ts.convertCompilerOptionsFromJson(mergedConfig.compilerOptions, resolvedDir);
    if (converted.errors.length > 0) {
      configError = `tsconfig.json: ${converted.errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, ' ')).join('; ')}`;
    }
  }
  const fingerprint = await fingerprintProjectFiles(
    ts,
    resolvedDir,
    [...allRelFiles, ...extraTsConfigFiles],
    deadlineMs,
  );
  if (fingerprint === null) return timedOutResult(0);
  const cached = projectCheckCache.get(resolvedDir);
  if (cached && cached.fingerprint === hashRetainedFingerprint(fingerprint)) return cloneProjectCheckResult(cached.result);

  // R2-P1-S12-M2/L2: a missing/unparseable `extends` base or a
  // malformed referenced config fails the check outright with the
  // config named — the old code silently dropped it and then reported
  // false MISSING_IMPORTs for every aliased import. Never cached (like
  // a timeout): the fingerprint cannot see a missing base file created
  // outside the project dir, so a cached config error could outlive
  // its own fix.
  if (configError !== undefined) {
    return {
      ok: false,
      // R2-P2-S12-M3: no file was checked — do not claim otherwise.
      filesChecked: 0,
      issues: [{
        file: 'tsconfig.json',
        code: 'TSCONFIG_ERROR',
        message: configError,
        category: 'type-error',
      }],
      typeCheckRan: false,
      unlistedDependencies: [],
    };
  }

  // D-slice: a cached verdict is free, so the budget only starts
  // mattering once real work begins — from here on, every awaited
  // phase checks the deadline before doing more work.
  if (Date.now() > deadlineMs) return timedOutResult(0);

  const allRelSet = new Set(allRelFiles);
  let hasPkgJson = false;
  let declaredDeps = new Set<string>();
  let pkgParseError: string | undefined;
  const subpackageErrors: Array<{ file: string; message: string }> = [];
  if (allRelSet.has('package.json')) {
    const pkgRaw = await fs.readFile(path.join(resolvedDir, 'package.json'), 'utf-8').catch(() => '');
    const pkgInfo = readDeclaredPackages(pkgRaw);
    hasPkgJson = pkgInfo.hasPkgJson;
    declaredDeps = pkgInfo.declared;
    pkgParseError = pkgInfo.parseError;
    // R2-P3-S12-L4: self-referencing the package's own name is valid.
    if (pkgInfo.ownName) declaredDeps.add(pkgInfo.ownName);
  }
  // R2-P3-S12-L4: monorepo subpackage manifests declare deps too —
  // workspace-declared packages reported UNLISTED_DEP before.
  for (const rel of allRelFiles) {
    if (rel === 'package.json' || !rel.endsWith('/package.json')) continue;
    if (Date.now() > deadlineMs) return timedOutResult(0);
    const raw = await fs.readFile(path.join(resolvedDir, rel), 'utf-8').catch(() => '');
    if (!raw) continue;
    const info = readDeclaredPackages(raw);
    for (const dep of info.declared) declaredDeps.add(dep);
    if (info.ownName) declaredDeps.add(info.ownName);
    if (info.parseError !== undefined) {
      subpackageErrors.push({ file: rel, message: info.parseError.replace(/^package\.json/, rel) });
    }
    if (info.hasPkgJson) hasPkgJson = true;
  }

  const exportMap = new Map<string, ExportSummary>();
  const importMap = new Map<string, ImportEntry[]>();

  let parsedCount = 0;
  const oversizedFiles: string[] = [];
  for (const rel of codeRelFiles) {
    // D-slice: the file-read phase is awaited, so the deadline can
    // fire between reads instead of only after the whole check.
    // R2-P2-S12-M3: report the files actually read/parsed so far.
    if (Date.now() > deadlineMs) return timedOutResult(parsedCount);
    parsedCount++;
    const code = await fs.readFile(path.join(resolvedDir, rel), 'utf-8').catch(() => '');
    // R2-P3-S12-M3: one pathological file's synchronous AST parse is
    // un-preemptible — past the cap, name it instead of stalling.
    if (code.length > 8 * 1024 * 1024) {
      oversizedFiles.push(rel);
      exportMap.set(rel, { hasDefault: true, hasStarExport: true, named: new Set() });
      importMap.set(rel, []);
      continue;
    }
    const parsed = parseExportsAndImports(ts, rel, code);
    exportMap.set(rel, parsed.exports);
    importMap.set(rel, parsed.imports);
  }
  // R2-P3-S12-M4: ambient declaration files + their `declare module`
  // names (rooted in the type program below; the names also suppress
  // unlisted/missing-module noise for shimmed packages).
  const declarationRelFiles = allRelFiles.filter((f) => isDeclarationFile(f));
  const ambientModuleNames = new Set<string>();
  for (const rel of declarationRelFiles) {
    if (Date.now() > deadlineMs) return timedOutResult(parsedCount);
    const code = await fs.readFile(path.join(resolvedDir, rel), 'utf-8').catch(() => '');
    if (code.length > 1024 * 1024) continue;
    for (const m of code.matchAll(/declare\s+module\s+['"]([^'"]+)['"]/g)) {
      ambientModuleNames.add(m[1]);
    }
  }

  // R2-P2-S12-L4: one collector for import loop + type chunks.
  const collector: IssueCollector = { seen: new Set<string>(), issues: [], total: 0 };
  const issues = collector.issues;
  // Bare packages the code imports but package.json does not declare —
  // collected alongside the UNLISTED_DEP issues so installers can name
  // exactly what is missing without re-parsing issue text.
  const unlistedDeps = new Set<string>();
  const pushIssue = (issue: ProjectIssue): void => pushCollected(collector, issue);
  // R2-P2-S12-L5: a malformed package.json is its own named issue
  // (mirroring TSCONFIG_ERROR), not a wall of false missing-imports.
  if (pkgParseError !== undefined) {
    pushIssue({
      file: 'package.json',
      code: 'PACKAGE_JSON_ERROR',
      message: pkgParseError,
      category: 'type-error',
    });
  }

  for (const err of subpackageErrors) {
    pushIssue({ file: err.file, code: 'PACKAGE_JSON_ERROR', message: err.message, category: 'type-error' });
  }
  for (const rel of oversizedFiles) {
    pushIssue({
      file: rel,
      code: 'FILE_TOO_LARGE',
      message: `${rel} is too large to parse within the check budget — split it into smaller modules`,
      category: 'type-error',
    });
  }

  const tsPaths = readTsPathConfig(ts, resolvedDir);
  const projectHasNodeModules = fsSync.existsSync(path.join(resolvedDir, 'node_modules'));

  const validateResolvedTargetExports = (rel: string, imp: ImportEntry, target: string): void => {
    const targetExports = exportMap.get(target);
    // R2-P2-S12-L6: type-only imports are validated too — the export
    // summary records type exports, and for JS importers nothing else
    // checks `import type { Missing }` at all.
    if (!targetExports) return;
    // R2-P1-S12-L4: the default check runs regardless of hasStarExport —
    // `export *` re-exports named bindings but NEVER a default, so the
    // old guard let `import def from './starOnly'` pass. The named
    // loop still skips star targets (their names live in the re-exported
    // module, which this checker cannot see).
    if (imp.hasDefaultImport && !targetExports.hasDefault) {
      pushIssue({
        file: rel,
        line: imp.line,
        code: 'MISSING_DEFAULT_EXPORT',
        message: `Module '${target}' has no default export (imported as default by ${rel})`,
        category: 'export-mismatch',
      });
    }
    if (targetExports.hasStarExport) return;
    for (const named of imp.namedImports) {
      if (!targetExports.named.has(named)) {
        pushIssue({
          file: rel,
          line: imp.line,
          code: 'MISSING_NAMED_EXPORT',
          message: `Module '${target}' has no exported member '${named}' (imported by ${rel})`,
          category: 'export-mismatch',
        });
      }
    }
  };

  const pkgJsonCache = new Map<string, unknown>();
  const tsCodeRelFilesEarly = codeRelFiles.filter((f) => /\.(?:ts|tsx|mts|cts)$/i.test(f));
  const nonTsTotal = codeRelFiles.length - tsCodeRelFilesEarly.length;
  let importCheckedNonTs = 0;
  for (const rel of codeRelFiles) {
    // R2-P3-S12-M3: the import loop had no deadline test at all.
    if (Date.now() > deadlineMs) {
      return timedOutResult(importCheckedNonTs, issues, [...unlistedDeps], collector.total);
    }
    const entries = importMap.get(rel) ?? [];
    for (const imp of entries) {
      const spec = imp.specifier;
      if (
        !spec ||
        spec.startsWith('//') ||
        spec.startsWith('#') ||
        spec.startsWith('~icons/') ||
        // R2-P3-S12-L4: scheme specifiers (virtual:, cloudflare:,
        // bun:, data:, https:) are bundler/runtime-provided. A
        // single-letter scheme is a drive path, not a scheme.
        (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec) && !/^[a-zA-Z]:[\\/]/.test(spec)) ||
        ambientModuleNames.has(spec)
      ) {
        continue;
      }
      if (imp.isTemplatePrefix) {
        // R2-P3-S12-L4: template dynamic import — validate what the
        // static prefix proves: a relative prefix must have files
        // under it; a bare prefix's package must be declared.
        if (spec.startsWith('./') || spec.startsWith('../')) {
          const fromDir = path.posix.dirname(rel);
          const joined = path.posix.normalize(fromDir === '.' ? spec : path.posix.join(fromDir, spec));
          const dirPrefix = joined.endsWith('/') ? joined : `${joined}`;
          const anyUnder =
            resolveCandidateInSet(joined.replace(/\/$/, ''), allRelSet) !== null ||
            allRelFiles.some((f) => f.startsWith(dirPrefix));
          if (!anyUnder && !joined.startsWith('..')) {
            pushIssue({
              file: rel,
              line: imp.line,
              code: 'MISSING_IMPORT',
              message: `Cannot find local module '${spec}...' imported by ${rel}`,
              category: 'missing-import',
            });
          }
        } else if (!spec.startsWith('/')) {
          const pkgRoot = extractPackageRoot(spec.replace(/\/$/, ''));
          if (
            pkgRoot &&
            !pkgRoot.startsWith('node:') &&
            !NODE_BUILTINS.has(pkgRoot) &&
            !SANDPACK_IMPLICIT_PACKAGES.has(pkgRoot) &&
            hasPkgJson &&
            !declaredDeps.has(pkgRoot)
          ) {
            unlistedDeps.add(pkgRoot);
            pushIssue({
              file: rel,
              line: imp.line,
              code: 'UNLISTED_DEP',
              message: `Package '${pkgRoot}' is imported in ${rel} but missing from package.json dependencies`,
              category: 'unlisted-dependency',
            });
          }
        }
        continue;
      }

      if (spec.startsWith('./') || spec.startsWith('../')) {
        const target = resolveRelativeTarget(rel, spec, allRelSet);
        if (!target) {
          pushIssue({
            file: rel,
            line: imp.line,
            code: 'MISSING_IMPORT',
            message: `Cannot find local module '${spec}' imported by ${rel}`,
            category: 'missing-import',
          });
          continue;
        }
        validateResolvedTargetExports(rel, imp, target);
      } else if (spec.startsWith('/')) {
        // R2-P2-S12-L6: Vite-style absolute specifiers resolve against
        // the project root, then public/ — a dangling one is flagged
        // instead of skipped entirely.
        const absRel = spec.slice(1).split('?')[0].split('#')[0];
        const target =
          resolveCandidateInSet(absRel, allRelSet) ??
          resolveCandidateInSet(`public/${absRel}`, allRelSet);
        if (!target) {
          pushIssue({
            file: rel,
            line: imp.line,
            code: 'MISSING_IMPORT',
            message: `Cannot find local module '${spec}' imported by ${rel}`,
            category: 'missing-import',
          });
          continue;
        }
        validateResolvedTargetExports(rel, imp, target);
      } else {
        const aliasHit = resolveLocalAliasTarget(spec, tsPaths, allRelSet);
        if (aliasHit.isAlias) {
          if (!aliasHit.resolved) {
            pushIssue({
              file: rel,
              line: imp.line,
              code: 'MISSING_IMPORT',
              message: `Cannot find local module '${spec}' imported by ${rel}`,
              category: 'missing-import',
            });
            continue;
          }
          validateResolvedTargetExports(rel, imp, aliasHit.resolved);
          continue;
        }
        // Bare npm package specifier
        const pkgRoot = extractPackageRoot(spec);
        if (pkgRoot.startsWith('node:') || NODE_BUILTINS.has(pkgRoot)) continue;
        // R2-P1-S12-M3: a deep subpath of an INSTALLED package must
        // resolve on disk — `import 'pkg/nonexistent'` used to pass
        // both checkers (the import loop saw only the declared root,
        // the type check swallowed TS2307 for the whole package).
        // Only when the package itself is installed: an uninstalled
        // package's subpaths cannot be judged from disk (R2-P2-S12-M1:
        // declared-but-uninstalled deep imports are valid until the
        // runtime install says otherwise).
        if (spec !== pkgRoot && projectHasNodeModules) {
          const pkgDir = path.join(resolvedDir, 'node_modules', ...pkgRoot.split('/'));
          if (fsSync.existsSync(pkgDir)) {
            const subpath = spec.slice(pkgRoot.length + 1).split('?')[0].split('#')[0];
            if (subpath && !bareSubpathResolvesOnDisk(pkgDir, subpath, pkgJsonCache)) {
              pushIssue({
                file: rel,
                line: imp.line,
                code: 'MISSING_IMPORT',
                message: `Cannot find module '${spec}' imported by ${rel} (subpath '${subpath}' does not exist in installed package '${pkgRoot}')`,
                category: 'missing-import',
              });
              continue;
            }
          }
        }
        if (SANDPACK_IMPLICIT_PACKAGES.has(pkgRoot)) continue;
        if (hasPkgJson && !declaredDeps.has(pkgRoot)) {
          const installedInProject = projectHasNodeModules && fsSync.existsSync(path.join(resolvedDir, 'node_modules', ...pkgRoot.split('/')));
          if (!installedInProject) {
            unlistedDeps.add(pkgRoot);
            pushIssue({
              file: rel,
              line: imp.line,
              code: 'UNLISTED_DEP',
              message: `Package '${pkgRoot}' is imported in ${rel} but missing from package.json dependencies`,
              category: 'unlisted-dependency',
            });
          }
        }
      }
    }
    if (!/\.(?:ts|tsx|mts|cts)$/i.test(rel)) importCheckedNonTs++;
  }

  const suppressedUninstalled = new Set<string>();
  let typeCheckRan = false;
  let typeCheckError: string | undefined;
  let filesCheckedCount = codeRelFiles.length;
  // R2-P3-S12-M3: hoisted so the crash path reports the same
  // actually-checked count as timeout/early-stop (non-TS import-
  // checked + TS files in completed chunks), not every code file.
  let chunksDone = 0;
  let tsChunkTotal = 0;
  let nonTsChunkCount = codeRelFiles.length;
  try {
    // D-slice: the budget gates the synchronous ts.createProgram
    // phase — a program already running cannot be pre-empted on this
    // thread, so a check that already spent its budget never starts
    // it. R2-P1-S12-M1: the program runs in MAX_CHECKED_FILES-sized
    // chunks of .ts/.tsx files (the old code capped the WHOLE check
    // at 80 files and silently skipped the rest) — every chunk checks
    // the deadline first, and pushIssue dedupes diagnostics for files
    // shared across chunks (transitively imported files appear in more
    // than one program).
    const tsCodeRelFiles = tsCodeRelFilesEarly;
    const nonTsCount = nonTsTotal;
    tsChunkTotal = tsCodeRelFiles.length;
    nonTsChunkCount = nonTsCount;
    for (let start = 0; start < tsCodeRelFiles.length; start += MAX_CHECKED_FILES) {
      // R2-P2-S12-L4: once the stored-issue cap is full, more chunks
      // only burn the budget producing discarded issues — stop and
      // report truncation (totalIssues is then a lower bound).
      if (issues.length >= MAX_DIAGNOSTICS && collector.total > issues.length) {
        filesCheckedCount =
          nonTsCount + Math.min(chunksDone * MAX_CHECKED_FILES, tsCodeRelFiles.length);
        break;
      }
      if (Date.now() > deadlineMs) {
        // R2-P2-S12-M3: actually-checked = non-TS files (import loop)
        // + TS files in completed chunks, not every code file.
        return timedOutResult(
          nonTsCount + Math.min(chunksDone * MAX_CHECKED_FILES, tsCodeRelFiles.length),
          issues,
          [...unlistedDeps],
          collector.total,
        );
      }
      const chunkAbs = tsCodeRelFiles.slice(start, start + MAX_CHECKED_FILES).map((rel) => path.join(resolvedDir, rel));
      runInProcessTypeCheck(ts, resolvedDir, chunkAbs, declaredDeps, allRelSet, tsPaths, collector, {
        suppressAllBare2307: pkgParseError !== undefined,
        declarationFilesAbs: declarationRelFiles.map((rel) => path.join(resolvedDir, rel)),
        ambientModuleNames,
        suppressedUninstalled,
      });
      chunksDone++;
      typeCheckRan = true;
    }
  } catch (err: unknown) {
    // M14: a crashed type-check used to be swallowed and the project
    // reported as cleanly verified — including the TypeScript the check
    // never ran. Surface it: the result is not ok and callers must not
    // claim TypeScript was verified (see typeCheckError / typeCheckRan).
    typeCheckError = err instanceof Error ? err.message : String(err);
    filesCheckedCount =
      nonTsChunkCount + Math.min(chunksDone * MAX_CHECKED_FILES, tsChunkTotal);
  }

  const result: ProjectCheckResult = {
    ok: collector.total === 0 && typeCheckError === undefined,
    filesChecked: filesCheckedCount,
    issues,
    typeCheckRan,
    unlistedDependencies: [...unlistedDeps],
    totalIssues: collector.total,
    issuesTruncated: collector.total > issues.length,
    ...(suppressedUninstalled.size > 0
      ? { suppressedUninstalledPackages: [...suppressedUninstalled].sort() }
      : {}),
    ...(typeCheckError !== undefined ? { typeCheckError } : {}),
  };
  // R2-P2-S12-L7: store a copy, and only if no invalidation landed
  // while this run was in flight. R2-P3-S12-L2: crash verdicts are
  // never cached (like timeouts/config errors) — a transient crash
  // must not replay until a file changes.
  if (
    typeCheckError === undefined &&
    projectCheckClearGeneration === clearGenerationAtStart &&
    (projectCheckGenerations.get(resolvedDir) ?? 0) === generationAtStart
  ) {
    setProjectCheckCache(resolvedDir, { fingerprint, result: cloneProjectCheckResult(result) });
  }
  return result;
}
