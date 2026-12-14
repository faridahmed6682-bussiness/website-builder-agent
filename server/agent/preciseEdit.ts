// Precise-edit engines for the coder: ast-grep (structural search/rewrite)
// and ts-morph (type-aware rename/move). Report Part 1 #3 + #6.
//
// ast-grep (MIT, Rust binary): matches code by AST shape via tree-sitter,
// so a rename never rewrites comments, strings, or unrelated same-named
// symbols. It is SYNTAX-ONLY — no type, scope, control-flow or data-flow
// analysis — so it cannot "rename this symbol, not that same-named one".
// That is ts-morph's job.
//
// ts-morph (MIT, TypeScript Compiler API wrapper): full type + symbol
// information — find all references, rename a symbol across files, move
// files updating imports. Heavy per use (loads a whole TS program), so it
// runs ON-DEMAND ONLY, scoped to the changed package, never in the web
// request path and never at import time (dynamic import below).
//
// Both engines are OPTIONAL at runtime:
//   - ast-grep is a binary invoked as `ast-grep` — NEVER `sg` (on Linux
//     `sg` is the setgroups system command). When the binary is absent the
//     tools return { available: false, skipped: true, reason } — they never
//     throw and never fail a build. Install with `npm i -g @ast-grep/cli`.
//   - ts-morph is a runtime dependency, loaded with a dynamic import the
//     first time rename_symbol / move_file runs. If the import fails the
//     tools return { success: false, error } — never throw.
// Tool executors live in geminiService.executeServerTool; this module only
// runs the engines on already-guard-checked absolute paths. Every function
// here also refuses, as defence in depth, to touch anything outside the
// rootDir it was given.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { canonicalInside, canonicalizePath } from './pathSafety.ts';
import { scrubbedChildEnv } from './childEnv.ts';
import { withScanBudgetSlot } from './childRamBudget.ts';
import { isSecretPath } from './secretDenyList.ts';
import { PROTECTED_FILES } from './planFile.ts';
import type {
  ClassDeclaration,
  EnumDeclaration,
  FunctionDeclaration as TsMorphFunctionDeclaration,
  InterfaceDeclaration,
  Node,
  Project as TsMorphProject,
  SourceFile,
  TypeAliasDeclaration,
  VariableDeclaration,
} from 'ts-morph';

const execFilePromise = promisify(execFile);

/** The ast-grep binary name. Never `sg` — on Linux that is a system command. */
export const AST_GREP_BIN = 'ast-grep';

const AST_GREP_TIMEOUT_MS = 30000;
const MAX_PROGRAM_FILES = 2000;
/** R2-P3-S13-M1: directory-visit budget for the no-tsconfig walk —
 * the file cap alone cannot stop a tree of tens of thousands of
 * code-free directories being walked in full. */
const MAX_PROGRAM_DIRS = 2000;
const TS_MORPH_TIMEOUT_NOTE = 'ts-morph loads a whole TS program; allow several seconds on first use.';

function isPathInsideDir(dir: string, target: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(target));
  // R2-P2-S13-L6: separator-aware — a child literally named '..foo'
  // is INSIDE; only '..' itself or a '../' prefix escapes.
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'Unknown error';
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'ENOENT';
}

function capText(text: string, n: number): string {
  return text.length <= n ? text : `${text.slice(0, n)}…`;
}

// ---------------------------------------------------------------------------
// ast-grep
// ---------------------------------------------------------------------------

export interface AstGrepMatch {
  file: string;
  line: number;
  column: number;
  text: string;
  lineText: string;
}

export interface AstGrepSearchResult {
  available: boolean;
  skipped?: boolean;
  reason?: string;
  pattern: string;
  count: number;
  matches: AstGrepMatch[];
}

interface AstGrepJsonMatch {
  text?: unknown;
  file?: unknown;
  range?: { start?: { line?: unknown; column?: unknown } };
  lines?: unknown;
}

/** True when the ast-grep binary answers `--version`. Only a `true`
 * result is cached per process (L3): a cached `false` would keep
 * reporting unavailable forever if the binary is installed after
 * process start, so a failed probe is retried on the next call. */
let astGrepAvailableCache = false;
export async function isAstGrepAvailable(): Promise<boolean> {
  if (astGrepAvailableCache) return true;
  try {
    // Pass1 A05-M1: scrubbed env on every ast-grep spawn.
    await execFilePromise(AST_GREP_BIN, ['--version'], { timeout: 10000, env: scrubbedChildEnv() });
    astGrepAvailableCache = true;
  } catch {
    // Not cached — a later install is picked up without a restart.
  }
  return astGrepAvailableCache;
}

/** R2-P2-S13-L4: `--lang` values are allow-listed — an unvalidated
 * value is at best a confusing binary error and at worst flag-shaped
 * input reaching the CLI parser. */
const AST_GREP_LANGS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs',
  'typescript', 'javascript', 'html', 'css', 'json', 'yaml', 'toml',
  'python', 'go', 'rust', 'java', 'c', 'cpp', 'csharp', 'php', 'ruby',
  'swift', 'kotlin', 'scala', 'bash', 'sh', 'markdown', 'md', 'xml',
  'sql', 'lua', 'haskell', 'elixir', 'erlang', 'dart', 'vue', 'svelte',
]);

function astGrepLangRefusal(lang: string | undefined): string | null {
  if (lang === undefined || lang === '') return null;
  return AST_GREP_LANGS.has(lang.toLowerCase())
    ? null
    : `Unsupported ast-grep language "${lang}" — use one of ts, tsx, js, jsx, html, css (or omit Language to infer it).`;
}

function astGrepArgs(
  pattern: string,
  lang: string | undefined,
  target: string,
  rewrite?: string,
): string[] {
  const args = ['run', '--pattern', pattern];
  if (rewrite !== undefined) {
    // --json must NOT be passed with a rewrite: it makes ast-grep print
    // JSON and skip applying the changes (verified against ast-grep 0.51.3).
    args.push('--rewrite', rewrite, '--update-all');
  } else {
    args.push('--json');
  }
  if (lang) args.push('--lang', lang.toLowerCase());
  // R2-P2-S13-L4: a bare positional target beginning with '-' (a
  // directory literally named '-x') would be parsed as a flag
  // ('--stdin' would hang to the timeout). Prefix relative targets
  // with './' so they can never be flag-shaped.
  args.push(target.startsWith('-') ? './' + target : target);
  return args;
}

/**
 * Parse ast-grep `--json` output. `malformed` is true when the output
 * is present but is not parseable JSON (or not an array) — the caller
 * reports that as a skipped search instead of silently returning zero
 * matches (L2), so a format drift in the binary can never look like
 * "pattern genuinely matched nothing". Empty output is zero matches,
 * not malformed: ast-grep prints nothing when nothing matches.
 */
function parseAstGrepJson(stdout: string): { matches: AstGrepMatch[]; malformed: boolean } {
  const trimmed = stdout.trim();
  if (!trimmed) return { matches: [], malformed: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return { matches: [], malformed: true };
  }
  if (!Array.isArray(parsed)) return { matches: [], malformed: true };
  const out: AstGrepMatch[] = [];
  for (const raw of parsed as unknown[]) {
    // R2-P2-S13-L5: entry-level format drift is malformed too — a
    // non-object entry, or one missing file/range/text, must not
    // silently shrink the reported match count.
    if (typeof raw !== 'object' || raw === null) return { matches: [], malformed: true };
    const item = raw as AstGrepJsonMatch;
    const start = item.range?.start;
    if (
      typeof item.file !== 'string' || item.file === '' ||
      typeof start?.line !== 'number' || typeof start?.column !== 'number' ||
      typeof item.text !== 'string'
    ) {
      return { matches: [], malformed: true };
    }
    out.push({
      file: item.file,
      line: start.line + 1,
      column: start.column + 1,
      text: item.text,
      lineText: typeof item.lines === 'string' ? item.lines : '',
    });
  }
  return { matches: out, malformed: false };
}

/**
 * Structural search: find every code location matching `pattern` under
 * `target` (file or directory, relative to `cwd`). Comments and strings
 * never match — they are not AST nodes with that shape. Returns
 * available:false when the binary is absent.
 */
export async function runAstGrepSearch(opts: {
  pattern: string;
  lang?: string;
  target: string;
  cwd: string;
  /** Cap on returned matches (default 100). The rewrite path passes
   * Infinity so its changed-files list is complete (L1). */
  maxMatches?: number;
  /** Pass1 A05-M5: per-file admissibility (workspace-relative path).
   * Matches in files the predicate rejects are dropped — the target
   * check alone let a search rooted at '.' return matches from
   * secret/foreign files under it. */
  fileFilter?: (relPath: string) => boolean;
}): Promise<AstGrepSearchResult> {
  const pattern = opts.pattern.trim();
  if (!pattern) {
    return { available: true, pattern: opts.pattern, count: 0, matches: [], skipped: true, reason: 'Pattern is required.' };
  }
  const langRefusal = astGrepLangRefusal(opts.lang);
  if (langRefusal) {
    return { available: true, pattern, count: 0, matches: [], skipped: true, reason: langRefusal };
  }
  const targetAbs = path.resolve(opts.cwd, opts.target);
  // M2: canonical, not lexical — a symlinked target escaping the root
  // must be refused even when the lexical path looks inside it.
  if (!canonicalInside(opts.cwd, targetAbs)) {
    return { available: true, pattern, count: 0, matches: [], skipped: true, reason: 'Search path is outside the working directory.' };
  }
  let stdout: string;
  try {
    ({ stdout } = await withScanBudgetSlot(() => execFilePromise(AST_GREP_BIN, astGrepArgs(pattern, opts.lang, opts.target), {
      cwd: opts.cwd,
      timeout: AST_GREP_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024, // C14-L3
      env: scrubbedChildEnv(),
    })));
  } catch (err: unknown) {
    if (isEnoent(err)) {
      return {
        available: false,
        skipped: true,
        pattern,
        count: 0,
        matches: [],
        reason: 'ast-grep is not installed on this host (run `npm i -g @ast-grep/cli` to enable it). Fell back to nothing — use grep_search for a text search instead.',
      };
    }
    return { available: true, pattern, count: 0, matches: [], skipped: true, reason: `ast-grep failed: ${capText(errText(err), 300)}` };
  }
  const { matches, malformed } = parseAstGrepJson(stdout);
  if (malformed) {
    return { available: true, pattern, count: 0, matches: [], skipped: true, reason: 'ast-grep returned output that could not be parsed as JSON — the search was not performed (format drift in the binary?). Use grep_search for a text search instead.' };
  }
  // Pass1 A05-M5: drop matches in inadmissible files (secret /
  // protected / foreign) before counting or returning any text.
  const admissible = matches.filter((m) => {
    const rel = m.file.replace(/^\.\//, '').replace(/\\/g, '/');
    if (isSecretPath(rel)) return false;
    return opts.fileFilter ? opts.fileFilter(rel) : true;
  });
  const maxMatches = opts.maxMatches ?? 100;
  return { available: true, pattern, count: admissible.length, matches: admissible.slice(0, maxMatches) };
}

export interface AstGrepRewriteResult {
  available: boolean;
  skipped?: boolean;
  reason?: string;
  pattern: string;
  rewrite: string;
  applied: number;
  /** R2-P2-S13-L5: false when ast-grep's stderr did not confirm an
   * applied count — `applied` is then 0 (unknown, not asserted) and
   * `changedFiles` is the pre-rewrite candidate list. */
  appliedConfirmed?: boolean;
  note?: string;
  changedFiles: string[];
}

/**
 * Structural rewrite: apply `rewrite` to every code location matching
 * `pattern` under `target`, in place (`--update-all`, non-interactive).
 * Comments and strings are never rewritten. The file list comes from a
 * pre-rewrite search, so only files that actually matched are reported.
 */
export async function runAstGrepRewrite(opts: {
  pattern: string;
  rewrite: string;
  lang?: string;
  target: string;
  cwd: string;
  /** Pass1 A05-M5: per-file admissibility (workspace-relative path).
   * The rewrite runs --update-all over the whole target, so if ANY
   * matched file is inadmissible (secret/protected/foreign) the
   * whole rewrite is refused — ast-grep cannot rewrite a subset. */
  fileFilter?: (relPath: string) => boolean;
}): Promise<AstGrepRewriteResult> {
  const pattern = opts.pattern.trim();
  const rewrite = opts.rewrite;
  if (!pattern || !rewrite) {
    return { available: true, pattern, rewrite, applied: 0, changedFiles: [], skipped: true, reason: 'Pattern and Rewrite are both required.' };
  }
  // L1: the pre-rewrite search is uncapped, so `changedFiles` below
  // lists every file that matched — the tool-facing search still caps
  // its own `matches` at 100, but this internal call must not.
  const before = await runAstGrepSearch({ pattern, lang: opts.lang, target: opts.target, cwd: opts.cwd, maxMatches: Number.POSITIVE_INFINITY });
  if (!before.available || before.skipped) {
    return { available: before.available, pattern, rewrite, applied: 0, changedFiles: [], skipped: true, reason: before.reason };
  }
  if (before.count === 0) {
    return { available: true, pattern, rewrite, applied: 0, changedFiles: [] };
  }
  // Pass1 A05-M5: refuse the whole rewrite when any matched file is
  // secret, protected, or rejected by the caller's ownership filter
  // (--update-all would rewrite it too; there is no subset mode).
  // Symlinked matched files are refused as well: writing through a
  // link can land outside the target tree.
  for (const file of new Set(before.matches.map((m) => m.file))) {
    const rel = file.replace(/^\.\//, '').replace(/\\/g, '/');
    const base = rel.split('/').pop() || '';
    if (isSecretPath(rel) || PROTECTED_FILES.has(base.toLowerCase())
      || (opts.fileFilter && !opts.fileFilter(rel))) {
      return {
        available: true, pattern, rewrite, applied: 0, changedFiles: [], skipped: true,
        reason: `Refusing rewrite: a match is in ${rel}, which is secret/protected or belongs to another browser. Narrow SearchPath to your own project files.`,
      };
    }
    const lst = await fs.lstat(path.resolve(opts.cwd, file)).catch(() => null);
    if (lst?.isSymbolicLink()) {
      return {
        available: true, pattern, rewrite, applied: 0, changedFiles: [], skipped: true,
        reason: `Refusing rewrite: ${rel} is a symlink — rewriting through it could modify a file outside the target.`,
      };
    }
  }
  const targetAbs = path.resolve(opts.cwd, opts.target);
  // M2: canonical, not lexical — a symlinked directory target escaping
  // the root must be refused before any file is rewritten through it.
  if (!canonicalInside(opts.cwd, targetAbs)) {
    return { available: true, pattern, rewrite, applied: 0, changedFiles: [], skipped: true, reason: 'Rewrite path is outside the working directory.' };
  }
  let stderr = '';
  try {
    ({ stderr } = await withScanBudgetSlot(() => execFilePromise(AST_GREP_BIN, astGrepArgs(pattern, opts.lang, opts.target, rewrite), {
      cwd: opts.cwd,
      timeout: AST_GREP_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      env: scrubbedChildEnv(),
    })));
  } catch (err: unknown) {
    if (isEnoent(err)) {
      return {
        available: false,
        skipped: true,
        pattern,
        rewrite,
        applied: 0,
        changedFiles: [],
        reason: 'ast-grep is not installed on this host (run `npm i -g @ast-grep/cli` to enable it). No files were changed — use replace_file_content for a text edit instead.',
      };
    }
    return { available: true, pattern, rewrite, applied: 0, changedFiles: [], skipped: true, reason: `ast-grep rewrite failed: ${capText(errText(err), 300)}` };
  }
  // ast-grep reports "Applied N changes" on stderr.
  // R2-P2-S13-L5: when stderr does not confirm a count, do NOT assert
  // the pre-rewrite match count as applied (files may have changed
  // between search and rewrite) — report applied as unknown (0 with
  // appliedConfirmed:false) and name the candidate files as such.
  const appliedMatch = /Applied (\d+) change/i.exec(stderr);
  const changedFiles = [...new Set(before.matches.map((m) => m.file))];
  if (!appliedMatch) {
    return {
      available: true,
      pattern,
      rewrite,
      applied: 0,
      appliedConfirmed: false,
      note: `ast-grep did not confirm how many changes it applied; up to ${String(before.count)} match(es) in the listed file(s) may have changed — verify with ast_grep_search / view_file.`,
      changedFiles,
    };
  }
  return { available: true, pattern, rewrite, applied: Number(appliedMatch[1]), appliedConfirmed: true, changedFiles };
}

// ---------------------------------------------------------------------------
// ts-morph (type-aware rename / move)
// ---------------------------------------------------------------------------

type TsMorphModule = typeof import('ts-morph');

let tsMorphPromise: Promise<TsMorphModule | null> | null = null;
/** Dynamic import only — ts-morph is never loaded until a tool needs it.
 * L3: a failed import is NOT cached — the promise is cleared so a
 * later call retries (ts-morph may become loadable after process
 * start); only a successful import is kept. */
function loadTsMorph(): Promise<TsMorphModule | null> {
  if (!tsMorphPromise) {
    tsMorphPromise = import('ts-morph').then(
      (mod) => mod,
      () => {
        tsMorphPromise = null;
        return null;
      },
    );
  }
  return tsMorphPromise;
}

// R2-P2-S13-L7: unicode identifiers (café, Δx) are valid TypeScript;
// reserved words are not valid binding names and are refused by name
// below instead of producing invalid code or a generic failure.
const VALID_IDENTIFIER = /^[$_\p{ID_Start}][$_\u200C\u200D\p{ID_Continue}]*$/u;
// R2-P3-S13-L4: ECMAScript keywords + future-reserved (`enum`) +
// strict-mode future-reserved (`implements`/`interface`/`let`/
// `package`/`private`/`protected`/`public`/`static` — modules are
// strict, so `const static = …` is a SyntaxError) + `await`/`yield`.
// Java-isms and TypeScript contextual words (`abstract`, `boolean`,
// `byte`, `char`, `double`, `final`, `float`, `goto`, `int`, `long`,
// `native`, `short`, `synchronized`, `transient`, `volatile`) are
// valid binding names and must not be refused.
const RESERVED_WORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends',
  'false', 'finally', 'for', 'function', 'if', 'import', 'in',
  'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with',
  'yield', 'let', 'static', 'await', 'implements', 'interface',
  'package', 'private', 'protected', 'public',
]);
const TS_SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);

/** Nearest tsconfig.json walking up from `startDir` without leaving `rootDir`. */
async function findTsConfig(startDir: string, rootDir: string): Promise<string | null> {
  let dir = path.resolve(startDir);
  const root = path.resolve(rootDir);
  while (isPathInsideDir(root, dir)) {
    const candidate = path.join(dir, 'tsconfig.json');
    try {
      // R2-P2-S13-L6: a DIRECTORY named tsconfig.json is not a config
      // (fs.access accepted it and Project construction threw), and a
      // tsconfig symlinked outside the root is not this project's.
      const st = await fs.stat(candidate);
      if (st.isFile() && canonicalInside(rootDir, candidate)) return candidate;
    } catch {
      // Not here — keep walking up.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

interface LoadedProject {
  project: TsMorphProject;
  scopeDir: string;
  /** M3: true when the no-tsconfig fallback could only scope to the
   * target file's own directory (no session project dir — rootDir is
   * the process cwd). Callers surface this in the result note so a
   * rename/move never reports success while references elsewhere
   * were never considered. */
  scopeNarrowed: boolean;
}

/** M5: refuse when the loaded program contains any source file
 * outside rootDir — project.save() would otherwise write it. The
 * tsconfig branch pulls files in via `include` / references; the
 * no-tsconfig branch can pull one in through a symlinked file inside
 * the scope. Throws; callers turn it into success:false. */
function assertProgramInsideRoot(project: TsMorphProject, rootDir: string, tsConfig?: string): void {
  const outside = project
    .getSourceFiles()
    .map((sf) => sf.getFilePath())
    .filter((p) => !canonicalInside(rootDir, p));
  if (outside.length === 0) return;
  const shown = outside.slice(0, 3).join(', ');
  const extra = outside.length > 3 ? ` (+${String(outside.length - 3)} more)` : '';
  const via = tsConfig ? `tsconfig ${path.relative(rootDir, tsConfig)} pulls in files` : 'the loaded program contains files';
  throw new Error(`${via} outside the working directory (${shown}${extra}) — refusing to rename/move rather than write outside it.`);
}

/**
 * Load a ts-morph Project scoped to the changed package: the nearest
 * tsconfig when one exists, else the file's directory subtree (never the
 * whole workspace — that would load thousands of files for one rename).
 *
 * M5: a tsconfig whose program reaches outside rootDir (an `include` of
 * `../shared`, a referenced project, …) is refused — project.save()
 * would otherwise write files outside the working directory. The
 * no-tsconfig branch gets the same guard for a symlinked file inside
 * the scope pointing outside.
 */
async function loadProject(
  tsMorph: TsMorphModule,
  fileAbs: string,
  rootDir: string,
): Promise<LoadedProject> {
  const fileDir = path.dirname(fileAbs);
  const tsConfig = await findTsConfig(fileDir, rootDir);
  if (tsConfig) {
    const project = new tsMorph.Project({
      tsConfigFilePath: tsConfig,
      skipAddingFilesFromTsConfig: false,
    });
    assertProgramInsideRoot(project, rootDir, tsConfig);
    return { project, scopeDir: path.dirname(tsConfig), scopeNarrowed: false };
  }
  // No tsconfig: scope to the file's own directory subtree when there
  // is no session project dir (rootDir is the process cwd) — the rename
  // / move still updates every reference inside that package, and the
  // narrowing is reported in the result note (M3), not silently missed.
  const scopeNarrowed = path.resolve(rootDir) === path.resolve(process.cwd());
  const scopeDir = isPathInsideDir(rootDir, fileDir) && !scopeNarrowed
    ? path.resolve(rootDir)
    : fileDir;
  const project = new tsMorph.Project({
    compilerOptions: {
      target: tsMorph.ScriptTarget.ES2020,
      module: tsMorph.ModuleKind.ESNext,
      moduleResolution: tsMorph.ModuleResolutionKind.Bundler,
      allowJs: true,
      strict: false,
    },
    skipAddingFilesFromTsConfig: true,
  });
  // R2-P2-S13-M6/L6: collect source files with a bounded walk
  // instead of a glob — node_modules/dist/.git are never entered (a
  // session with deps installed and no tsconfig used to load every
  // dependency file, then snapshotContents copied them all: a
  // hang/OOM risk on the 512 MB host), glob metacharacters in the
  // scope dir name cannot break or widen the set, and the file cap
  // is enforced BEFORE anything is loaded into the program.
  const collected: string[] = [];
  const seenDirs = new Set<string>();
  let dirsSeen = 0;
  const walk = async (dir: string): Promise<void> => {
    const canon = canonicalizePath(dir);
    if (seenDirs.has(canon)) return;
    seenDirs.add(canon);
    // R2-P3-S13-M1: directory budget alongside the file cap — refuse
    // by name (like the file cap) rather than silently truncating,
    // which would report a rename success with references missed.
    dirsSeen++;
    if (dirsSeen > MAX_PROGRAM_DIRS) {
      throw new Error(
        `the scoped program has more than ${String(MAX_PROGRAM_DIRS)} directories — refusing to walk it for a rename/move on this host; narrow the scope with a tsconfig.json in the package.`,
      );
    }
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue; // .git and dotfiles (glob parity)
      const abs = path.join(dir, e.name);
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        try {
          const st = await fs.stat(abs);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue; // broken link — nothing to load
        }
      }
      if (isDir) {
        if (e.name === 'node_modules' || e.name === 'dist') continue;
        // R2-P3-S13-M1: never follow a directory (symlinked or not)
        // whose canonical path leaves the root — the old glob did not
        // follow symlinked dirs, and traversing an outside tree paid
        // the full walk+load cost before assertProgramInsideRoot
        // refused. Mirror hasTsxFile/listCodeFiles: skip it.
        if (!canonicalInside(rootDir, abs)) continue;
        // A differently-named symlink alias to node_modules/dist (or a
        // subdirectory of one) is not entered either: any canonical
        // segment relative to the root counts, not just the basename.
        const relSegs = path.relative(canonicalizePath(rootDir), canonicalizePath(abs)).split(path.sep);
        if (relSegs.includes('node_modules') || relSegs.includes('dist')) continue;
        await walk(abs);
      } else if (isFile && TS_SOURCE_EXTS.has(path.extname(e.name).toLowerCase())) {
        collected.push(abs);
        if (collected.length > MAX_PROGRAM_FILES) {
          throw new Error(
            `the scoped program has more than ${String(MAX_PROGRAM_FILES)} source files — refusing to load it for a rename/move on this host; narrow the scope with a tsconfig.json in the package.`,
          );
        }
      }
    }
  };
  await walk(scopeDir);
  for (const f of collected) project.addSourceFileAtPath(f);
  // Same guard as the tsconfig branch: a symlinked file inside the
  // scope pointing outside must not be written by project.save().
  assertProgramInsideRoot(project, rootDir);
  return { project, scopeDir, scopeNarrowed };
}

function snapshotContents(project: TsMorphProject): Map<string, string> {
  const snap = new Map<string, string>();
  for (const sf of project.getSourceFiles()) {
    try {
      snap.set(sf.getFilePath(), sf.getFullText());
    } catch {
      // A file that cannot be read is skipped, never fatal.
    }
  }
  return snap;
}

/** Pass1 A05-M5: project.save() writes EVERY changed program file.
 * Before saving, refuse when the changed set touches a secret path
 * or a protected basename (server.ts / package.json / … anywhere) —
 * the named-file guard in the executor cannot see reference updates
 * landing in other files. Throws; callers report success:false and
 * nothing has been written yet. */
function assertChangedFilesAdmissible(
  project: TsMorphProject,
  before: Map<string, string>,
  rootDir: string,
): void {
  for (const sf of project.getSourceFiles()) {
    const p = sf.getFilePath();
    if (before.get(p) === sf.getFullText()) continue;
    const rel = path.relative(rootDir, p).replace(/\\/g, '/');
    const base = rel.split('/').pop() || '';
    if (isSecretPath(rel) || PROTECTED_FILES.has(base.toLowerCase())) {
      throw new Error(`refusing to save: the change would modify ${rel}, a secret/protected file. No files were changed.`);
    }
  }
}

function changedFilesSince(project: TsMorphProject, before: Map<string, string>, movedFrom?: string, movedTo?: string): string[] {
  const changed: string[] = [];
  for (const sf of project.getSourceFiles()) {
    const p = sf.getFilePath();
    if (before.get(p) !== sf.getFullText()) changed.push(p);
  }
  if (movedFrom && !changed.includes(movedFrom)) changed.push(movedFrom);
  if (movedTo && !changed.includes(movedTo)) changed.push(movedTo);
  return changed.sort();
}

type RenameableNode =
  | TsMorphFunctionDeclaration
  | ClassDeclaration
  | InterfaceDeclaration
  | TypeAliasDeclaration
  | EnumDeclaration
  | VariableDeclaration;

/** Find the declaration of `symbol` in `sf` that a type-aware rename can act on. */
function findRenameable(sf: SourceFile, symbol: string): RenameableNode | null {
  return (
    sf.getFunction(symbol) ??
    sf.getClass(symbol) ??
    sf.getInterface(symbol) ??
    sf.getTypeAlias(symbol) ??
    sf.getEnum(symbol) ??
    sf.getVariableDeclaration(symbol) ??
    null
  );
}

function countReferences(node: RenameableNode): number {
  try {
    const refs = (node as { findReferencesAsNodes?: () => Node[] }).findReferencesAsNodes?.();
    return refs ? refs.length : 0;
  } catch {
    return 0;
  }
}

export interface RenameSymbolResult {
  success: boolean;
  error?: string;
  note?: string;
  symbol?: string;
  newName?: string;
  referencesRenamed?: number;
  changedFiles?: string[];
}

/**
 * Type-aware rename: rename `symbol` declared in `file` to `newName`,
 * updating every reference across the loaded program — including imports
 * in other files — while leaving comments, strings, and unrelated
 * same-named symbols untouched. Heavy per use (loads a whole TS program):
 * on-demand only, scoped to the changed package.
 */
export async function renameSymbol(opts: {
  file: string;
  symbol: string;
  newName: string;
  rootDir: string;
}): Promise<RenameSymbolResult> {
  const symbol = opts.symbol.trim();
  const newName = opts.newName.trim();
  if (!symbol || !newName) {
    return { success: false, error: 'Symbol and NewName are both required.' };
  }
  if (!VALID_IDENTIFIER.test(newName)) {
    return { success: false, error: `NewName "${newName}" is not a valid TypeScript identifier.` };
  }
  if (RESERVED_WORDS.has(newName)) {
    return { success: false, error: `NewName "${newName}" is a reserved word and cannot be used as an identifier.` };
  }
  if (symbol === newName) {
    return { success: false, error: 'Symbol and NewName are identical — nothing to rename.' };
  }
  const fileAbs = path.resolve(opts.rootDir, opts.file);
  // M2: canonical, not lexical — a symlinked file escaping the root
  // must be refused even when the lexical path looks inside it.
  if (!canonicalInside(opts.rootDir, fileAbs)) {
    return { success: false, error: 'File is outside the working directory.' };
  }
  if (!TS_SOURCE_EXTS.has(path.extname(fileAbs).toLowerCase())) {
    return { success: false, error: `rename_symbol works on TypeScript/JavaScript source files (got ${path.extname(fileAbs) || 'no extension'}) — use ast_grep_rewrite or replace_file_content for other files.` };
  }
  const tsMorph = await loadTsMorph();
  if (!tsMorph) {
    return { success: false, error: `ts-morph could not be loaded on this host (${TS_MORPH_TIMEOUT_NOTE}). No files were changed — use ast_grep_rewrite for a syntax-only rename instead.` };
  }
  try {
    const { project, scopeDir, scopeNarrowed } = await loadProject(tsMorph, fileAbs, opts.rootDir);
    const sf = project.getSourceFile(fileAbs);
    if (!sf) {
      return { success: false, error: `File ${opts.file} is not part of the loaded TypeScript program (it may be excluded by tsconfig).` };
    }
    const target = findRenameable(sf, symbol);
    if (!target) {
      return { success: false, error: `No declaration named "${symbol}" was found in ${opts.file} (checked function / class / interface / type alias / enum / variable). Rename the declaration's file, or use ast_grep_rewrite for a syntax-only rename.` };
    }
    const references = countReferences(target);
    const before = snapshotContents(project);
    target.rename(newName);
    assertChangedFilesAdmissible(project, before, opts.rootDir);
    await project.save();
    const changed = changedFilesSince(project, before);
    // M3: when the scope was narrowed (no tsconfig, no session dir),
    // say so — references outside the file's directory were never
    // considered, and success must not imply otherwise.
    const scopeNote = scopeNarrowed
      ? ` Scope: no tsconfig found and no session project directory, so the rename covered only ${path.relative(opts.rootDir, scopeDir) || '.'} — references in other directories were not checked or updated.`
      : '';
    return {
      success: true,
      symbol,
      newName,
      referencesRenamed: references,
      changedFiles: changed.map((f) => path.relative(opts.rootDir, f).replace(/\\/g, '/')),
      note: `${TS_MORPH_TIMEOUT_NOTE}${scopeNote}`,
    };
  } catch (err: unknown) {
    return { success: false, error: `rename failed: ${capText(errText(err), 500)}` };
  }
}

export interface MoveTsFileResult {
  success: boolean;
  error?: string;
  note?: string;
  from?: string;
  to?: string;
  changedFiles?: string[];
}

/**
 * Type-aware move: move a TS/JS source file, updating every import that
 * pointed at it. For non-code files or whole directories use the `move`
 * tool instead (it does a plain filesystem move with no import updates).
 */
export async function moveTsFile(opts: {
  from: string;
  to: string;
  rootDir: string;
}): Promise<MoveTsFileResult> {
  const fromAbs = path.resolve(opts.rootDir, opts.from);
  const toAbs = path.resolve(opts.rootDir, opts.to);
  // M2: canonical, not lexical — a symlinked source or destination
  // escaping the root must be refused even when the lexical path
  // looks inside it.
  if (!canonicalInside(opts.rootDir, fromAbs) || !canonicalInside(opts.rootDir, toAbs)) {
    return { success: false, error: 'Source and destination must both stay inside the working directory.' };
  }
  if (fromAbs === toAbs) {
    return { success: false, error: 'Source and destination are the same path.' };
  }
  if (!TS_SOURCE_EXTS.has(path.extname(fromAbs).toLowerCase()) || !TS_SOURCE_EXTS.has(path.extname(toAbs).toLowerCase())) {
    return { success: false, error: 'move_file works on TypeScript/JavaScript source files — use the `move` tool for other files or directories.' };
  }
  try {
    // lstat, not access: a broken symlink at the destination is an
    // existing foreign entry, not a free name (H1).
    await fs.lstat(toAbs);
    return { success: false, error: `Destination ${opts.to} already exists — pick a different name or delete it first.` };
  } catch {
    // Destination free — proceed.
  }
  const tsMorph = await loadTsMorph();
  if (!tsMorph) {
    return { success: false, error: `ts-morph could not be loaded on this host (${TS_MORPH_TIMEOUT_NOTE}). No files were changed — use the \`move\` tool for a plain move (it does not update imports).` };
  }
  try {
    const { project, scopeDir, scopeNarrowed } = await loadProject(tsMorph, fromAbs, opts.rootDir);
    const sf = project.getSourceFile(fromAbs);
    if (!sf) {
      return { success: false, error: `File ${opts.from} is not part of the loaded TypeScript program (it may be excluded by tsconfig).` };
    }
    const before = snapshotContents(project);
    await fs.mkdir(path.dirname(toAbs), { recursive: true });
    sf.move(toAbs);
    assertChangedFilesAdmissible(project, before, opts.rootDir);
    await project.save();
    const changed = changedFilesSince(project, before, fromAbs, toAbs);
    // M3: same scope-narrowing disclosure as renameSymbol.
    const scopeNote = scopeNarrowed
      ? ` Scope: no tsconfig found and no session project directory, so the move covered only ${path.relative(opts.rootDir, scopeDir) || '.'} — imports in other directories were not checked or updated.`
      : '';
    return {
      success: true,
      from: opts.from,
      to: opts.to,
      changedFiles: changed.map((f) => path.relative(opts.rootDir, f).replace(/\\/g, '/')),
      note: `${TS_MORPH_TIMEOUT_NOTE}${scopeNote}`,
    };
  } catch (err: unknown) {
    return { success: false, error: `move failed: ${capText(errText(err), 500)}` };
  }
}
