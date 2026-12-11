/**
 * Real-npm-project discriminator — Swapnopur review change #1 (gap A).
 *
 * The problem: every BVF gate keyed its "React session" signal on
 * ".tsx file exists OR a .ts file imports react". That signal ALSO fires
 * for Sandpack sessions — the default stack (websiteDeployer.ts:430:
 * "React + TypeScript + Tailwind + Firebase (In-Browser Sandpack
 * Runtime) Mode"; intentGate.ts:578: BuildStack 'react' = Sandpack).
 * A Sandpack session has .tsx files and react imports but no
 * package.json BY DESIGN: it compiles in the browser, and the
 * in-process checker (projectTypeCheck.ts) validates it without one.
 * Gating it on "no package.json" broke compile_applet / run_build /
 * install for sessions that previously compiled fine, and the
 * post-coder scaffold step would inject a full npm template bundle
 * (package.json + vite.config.ts + tsconfig.json + src/main.tsx +
 * src/index.css) into a session that never needed one.
 *
 * The fix: a gate fires only when BOTH halves hold —
 *   React signal (the existing .tsx / react-import checks, unchanged)
 *   AND npm signal (this module).
 *
 * Proven npm signals (strongest first — each verified in code, see below):
 *   (a) beyond-react bare import: the session's code imports at least
 *       one bare npm package beyond react/react-dom. Proof it matters:
 *       projectTypeCheck.ts:38-41 SANDPACK_IMPLICIT_PACKAGES =
 *       {react, react-dom} — the checker silently ignores TS2307 for
 *       exactly those two (:837), and unlisted-dependency detection is
 *       gated on package.json existing (:1211: `if (hasPkgJson && ...)`).
 *       So a react-only session is fully checkable in-process without a
 *       package.json, while a session importing e.g. lucide-react /
 *       react-router-dom / axios cannot be validated that way — gating
 *       it is strictly better than the old TS-dump.
 *   (b) vite.config.* at the session root: a coder-written Vite entry
 *       proves npm intent. This is the WEAKEST of the three signals,
 *       and the proof wording matters: the Sandpack deployer prompt
 *       tells the model to write package.json + index.html +
 *       src/index.css + src/main.tsx + src/App.tsx
 *       (websiteDeployer.ts:430-440) and never asks for vite.config.ts
 *       — but the PLANNER prompt lists vite.config.ts as a Part 1
 *       scaffold file for every fresh React build
 *       (geminiService.ts:2887), so a session built through the
 *       parallel path may carry one even when the deployer prompt did
 *       not ask for it. Signal (b) is kept anyway: Sandpack ignores
 *       vite.config.* entirely, and the template writes package.json
 *       first, so a lone vite.config.* with no package.json still only
 *       makes sense for a Vite dev server / npm build — but (b) alone
 *       never stands in for the other halves, and the stub path
 *       (ensureScaffold.ts, audit fix H2) requires (b) or (a), never
 *       package.json-exists alone.
 *   (c) package.json already exists: already npm — gates already
 *       return null, kept here so the discriminator alone answers
 *       "does this session need server-side npm treatment?".
 *
 * Deliberately NOT signals: .tsx presence alone, react imports alone,
 * src/main.tsx presence alone (the deployer prompt tells the model to
 * write src/main.tsx for React builds, so a Sandpack session built by
 * the model has it too), or plan text mentioning "package.json" (the
 * planner prompt always lists it). No session-metadata signal exists:
 * `isSandpackReact` (geminiService.ts:4001/5454) is a property of a
 * preview-check result, not stored per session; BuildStack
 * (intentGate.ts:567) is prompt-derived; detectSessionDiskBuildStack
 * (apiOrchestrator.ts:3870) detects 'react' from App.tsx presence —
 * the same non-discriminating signal.
 *
 * Import graph: this module imports ONLY node builtins (plus
 * pathSafety.ts, which is itself builtins-only), so both
 * geminiService.ts and ensureScaffold.ts can import it without a
 * cycle (ensureScaffold.ts currently imports nothing from
 * geminiService.ts; geminiService.ts already imports projectTypeCheck.ts
 * and ensureScaffold.ts). The two-element implicit set below mirrors
 * projectTypeCheck.ts SANDPACK_IMPLICIT_PACKAGES (kept local so this
 * module stays dependency-free instead of pulling ts-morph in through
 * projectTypeCheck.ts); the builtins list mirrors its NODE_BUILTINS.
 */
import fs from 'node:fs/promises';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { canonicalizePath, canonicalInside } from './pathSafety.ts';

/** Packages the in-browser Sandpack runtime resolves itself — see header. */
export const SANDPACK_IMPLICIT_PACKAGES = new Set(['react', 'react-dom']);

// R2-P2-S13-L8: .mts/.cts/.cjs are valid Vite config spellings too.
const VITE_CONFIG_BASENAMES = new Set(['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.mts', 'vite.config.cts', 'vite.config.cjs']);

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);
/**
 * Scan bounds (audit fix M2): first 200 code files — the same cap
 * `listFilesWithExtension` uses (geminiService.ts:2226) — with an 8KB
 * head per file (the same head slice the compile/lint gates read).
 * The old comment claimed these were "the same bounds the existing
 * gate scans use"; the file cap was in fact 50, so a beyond-react
 * import in the 51st file (or in a .mjs file, then unscanned) was a
 * false negative.
 */
const MAX_SCAN_FILES = 200;
/** R2-P3-S13-L2: directory-visit budget for listCodeFiles, like
 * hasTsxFile's — the file cap alone cannot stop a tree of many
 * empty/code-free directories being walked unbounded. */
const MAX_SCAN_DIRS = 200;
const MAX_HEAD_BYTES = 8192;

/** Node builtins — a `from 'fs'` import is not an npm dependency. */
// R2-P2-S13-L8: derived from module.builtinModules so the list can
// never go stale again (async_hooks, diagnostics_channel, inspector,
// repl, trace_events, wasi, … were missing and counted as npm
// packages). Subpath builtins (fs/promises) contribute their root.
const NODE_BUILTINS = new Set<string>([
  ...builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : m).split('/')[0] as string),
]);

export type NpmSignalReason = 'package-json' | 'vite-config' | 'beyond-react-import' | 'none';

export interface NpmProjectSignal {
  /** True when the session needs server-side npm treatment. */
  isRealNpmProject: boolean;
  reason: NpmSignalReason;
  /** Sorted unique bare-package roots beyond react/react-dom found in code (empty unless reason is 'beyond-react-import'). */
  beyondReactImports: string[];
}

/**
 * Extract the module specifiers a code head actually imports — `from
 * 'x'`, side-effect `import 'x'`, a `require` call, a dynamic-import call —
 * while IGNORING specifier-like text inside comments and string
 * literals (audit fix L4: the old import regex matched a comment
 * containing `from 'axios'` and classified a react-only session as
 * real-npm). A small tokenizer instead of a regex: comments
 * (`//`, `/* *\/`) and string literals (`'...'`, `"..."`, `` `...` ``)
 * are skipped as non-code, and a specifier is only captured when it
 * directly follows `from` / `import` / `require` in code position
 * (a `.import` / `.require` property access is not a keyword use).
 * Regex literals are skipped the same way (R2-P1-S13-L7): a quote
 * inside a regex (e.g. `/['"]/`) used to open a phantom string that
 * swallowed the imports below it.
 * Known limitation, accepted deliberately: a template literal is
 * skipped opaquely, so a dynamic-import call whose literal sits
 * inside a `${ ... }` interpolation is not seen — such a specifier is
 * in practice a variable there, never a bare literal worth gating on.
 */
export function extractImportSpecifiers(code: string): string[] {
  const specs: string[] = [];
  const n = code.length;
  let i = 0;
  const isIdChar = (c: string): boolean => /[A-Za-z0-9_$]/.test(c);
  // Skip whitespace AND comments (a comment may sit between a keyword
  // and its specifier: `from /* note *\/ 'axios'`).
  const skipWsAndComments = (): void => {
    for (;;) {
      while (i < n && /\s/.test(code[i] as string)) i++;
      if (code.startsWith('//', i)) {
        const nl = code.indexOf('\n', i);
        i = nl === -1 ? n : nl + 1;
        continue;
      }
      if (code.startsWith('/*', i)) {
        const end = code.indexOf('*/', i + 2);
        i = end === -1 ? n : end + 2;
        continue;
      }
      return;
    }
  };
  // Read a quoted string starting at i (code[i] is the quote). Returns
  // the content, or null when unterminated (head slice cut it off).
  const readString = (): string | null => {
    const quote = code[i] as string;
    let j = i + 1;
    let out = '';
    while (j < n) {
      const c = code[j] as string;
      if (c === '\\') {
        out += code.slice(j, j + 2);
        j += 2;
        continue;
      }
      if (c === quote) {
        i = j + 1;
        return out;
      }
      if (c === '\n' && quote !== '`') {
        i = j;
        return null;
      }
      out += c;
      j++;
    }
    i = j;
    return null;
  };
  // R2-P1-S13-L7: regex literals. A `/` starts a regex (not division)
  // when the previous significant token cannot end an expression — an
  // operator, opener, separator, or a keyword that expects an
  // expression (return, typeof, case, …). After an identifier, number,
  // string, `)`, `]` or a postfix `++`/`--` it is division. Without
  // this, the first quote inside a regex (e.g. `/['"]/`) was read as
  // the start of a string and swallowed every real import below it —
  // and a regex shaped like `/from 'pkg'/` captured a phantom
  // specifier. The conservative choice for `)`/`]` (a regex after an
  // if-condition is missed) keeps a division from ever being eaten
  // as a regex.
  const REGEX_PREFIX_KEYWORDS = new Set([
    'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete',
    'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
  ]);
  // Last significant token before the current position: the last
  // identifier word, or the last punctuation char ('STR' after a
  // string literal, 'RE' after a regex literal, '++'/'--' after a
  // postfix increment/decrement). Whitespace and comments never
  // update it — they are transparent between tokens.
  let prevWord = '';
  let prevPunct = '';
  const regexAllowed = (): boolean => {
    if (prevWord !== '') return REGEX_PREFIX_KEYWORDS.has(prevWord);
    if (prevPunct === '') return true;
    if (prevPunct === 'STR' || prevPunct === 'RE' || prevPunct === '++' || prevPunct === '--') return false;
    return !/[A-Za-z0-9_$)\].]/.test(prevPunct);
  };
  // Skip a regex literal starting at i (code[i] === '/'): to the
  // closing unescaped `/` outside a character class (a `/` inside
  // `[...]` is literal), then its flags. Bails at a newline /
  // end-of-head for an unterminated literal.
  const skipRegex = (): void => {
    let j = i + 1;
    let inClass = false;
    while (j < n) {
      const c = code[j] as string;
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === '\n') {
        i = j;
        return;
      }
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) {
        j++;
        while (j < n && /[A-Za-z]/.test(code[j] as string)) j++;
        i = j;
        return;
      }
      j++;
    }
    i = j;
  };
  while (i < n) {
    const ch = code[i] as string;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (code.startsWith('//', i)) {
      const nl = code.indexOf('\n', i);
      i = nl === -1 ? n : nl + 1;
      continue;
    }
    if (code.startsWith('/*', i)) {
      const end = code.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      readString();
      prevWord = '';
      prevPunct = 'STR';
      continue;
    }
    if (ch === '/' && regexAllowed()) {
      skipRegex();
      prevWord = '';
      prevPunct = 'RE';
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < n && isIdChar(code[j] as string)) j++;
      const word = code.slice(i, j);
      // R2-P2-S13-L8: the property-access guard uses the previous
      // significant TOKEN, not the immediately preceding character —
      // `obj . import('x')` and `a?.require('x')` (spacing / optional
      // chaining) are property accesses, not keyword uses.
      const afterDot = prevPunct === '.';
      i = j;
      prevWord = word;
      prevPunct = '';
      if (afterDot) continue; // `obj.import` / `obj . require` — not a keyword use
      if (word !== 'from' && word !== 'import' && word !== 'require') continue;
      skipWsAndComments();
      // dynamic-import / require call: keyword, then `(`.
      let isCall = false;
      if ((word === 'import' || word === 'require') && code[i] === '(') {
        isCall = true;
        i++;
        skipWsAndComments();
      }
      const q = code[i];
      // R2-P2-S13-L8: a template-literal specifier in a dynamic
      // import / require call counts too (import(`axios`)) — unless
      // it interpolates, in which case it is not a bare literal.
      if (q === "'" || q === '"' || (q === '`' && isCall)) {
        const spec = readString();
        if (spec !== null && !spec.includes('${')) specs.push(spec);
        prevWord = '';
        prevPunct = 'STR';
      }
      continue;
    }
    if ((ch === '+' || ch === '-') && prevPunct === ch) prevPunct = ch + ch; // postfix ++/-- ends an expression
    else prevPunct = ch;
    prevWord = '';
    i++;
  }
  return specs;
}

/**
 * Bare-specifier package root (`@scope/name` keeps both segments), or
 * null for relative/absolute/builtin specifiers — and (audit fix H3)
 * for specifiers that are never valid npm packages at all:
 * `@/...` (a bare `@` scope with no package name — the conventional
 * path alias, mirroring projectTypeCheck.ts `resolveLocalAliasTarget`),
 * `~/...` (same), and the `virtual:` / `data:` / `http(s):` schemes.
 */
export function barePackageRoot(spec: string): string | null {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#')) return null;
  if (spec.startsWith('node:')) return null;
  if (spec === '@' || spec.startsWith('@/') || spec.startsWith('~/')) return null;
  if (
    spec.startsWith('virtual:') ||
    spec.startsWith('data:') ||
    spec.startsWith('http://') ||
    spec.startsWith('https://')
  ) {
    return null;
  }
  const parts = spec.split('/');
  if (spec.startsWith('@')) return parts.length >= 2 && parts[0] !== '' && parts[1] !== '' ? `${parts[0]}/${parts[1]}` : null;
  return parts[0] ?? null;
}

/**
 * Path-alias prefixes for a session (audit fix H3, second half): the
 * literal prefixes of the session tsconfig.json `compilerOptions.paths`
 * keys (`@/*` -> `@/`, `components/*` -> `components/`), plus the
 * conventional `@/` / `~/` aliases. A specifier starting with one of
 * these prefixes resolves to local code, not an npm package. The
 * prefix keeps its trailing `/`, so `@/` never also matches the
 * scoped package `@tanstack/react-query`. A missing/unparseable
 * tsconfig degrades to the conventional aliases only.
 */
/** R2-P2-S13-L8: tsconfig.json is JSONC — comments and trailing
 * commas are valid for tsc but made JSON.parse fail, so configured
 * path aliases were missed. Strip both (string-aware) before parsing. */
function stripJsonc(raw: string): string {
  let out = '';
  let i = 0;
  const n = raw.length;
  while (i < n) {
    const c = raw[i] as string;
    if (c === '"') {
      // Copy the string literal verbatim (escapes included).
      let j = i + 1;
      while (j < n) {
        if (raw[j] === '\\') j += 2;
        else if (raw[j] === '"') { j++; break; }
        else j++;
      }
      out += raw.slice(i, j);
      i = j;
      continue;
    }
    if (c === '/' && raw[i + 1] === '/') {
      const nl = raw.indexOf('\n', i);
      i = nl === -1 ? n : nl;
      continue;
    }
    if (c === '/' && raw[i + 1] === '*') {
      const end = raw.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (c === ',') {
      // Trailing comma: drop it when the next significant char is
      // } or ] (string contents never reach here — copied above).
      // R2-P3-S13-L3: skip comments as well as whitespace — the valid
      // JSONC shape `["./src/*"], /* alias */ }` kept its comma, the
      // parse threw, and configured aliases were silently missed.
      let j = i + 1;
      for (;;) {
        while (j < n && /\s/.test(raw[j] as string)) j++;
        if (raw[j] === '/' && raw[j + 1] === '/') {
          const nl = raw.indexOf('\n', j);
          j = nl === -1 ? n : nl;
          continue;
        }
        if (raw[j] === '/' && raw[j + 1] === '*') {
          const end = raw.indexOf('*/', j + 2);
          j = end === -1 ? n : end + 2;
          continue;
        }
        break;
      }
      if (raw[j] === '}' || raw[j] === ']') {
        i++;
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

export async function loadAliasPrefixes(sessionDir: string): Promise<string[]> {
  const prefixes = new Set<string>(['@/', '~/']);
  try {
    const raw = await fs.readFile(path.join(sessionDir, 'tsconfig.json'), 'utf-8');
    const parsed: unknown = JSON.parse(stripJsonc(raw));
    const paths =
      parsed !== null && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>).compilerOptions
        : undefined;
    const map =
      paths !== null && typeof paths === 'object'
        ? (paths as Record<string, unknown>).paths
        : undefined;
    if (map !== null && typeof map === 'object') {
      for (const key of Object.keys(map as Record<string, unknown>)) {
        const star = key.indexOf('*');
        // Pattern key (`@/*`): the literal part before `*` is the
        // prefix. Exact key (`@components`): the key itself, matched
        // only as a whole specifier (handled by the caller via the
        // trailing-slash rule — stored bare, see isAliasSpecifier).
        const literal = star === -1 ? key : key.slice(0, star);
        if (literal.length > 0) prefixes.add(literal);
      }
    }
  } catch {
    /* no tsconfig — conventional aliases only */
  }
  return [...prefixes];
}

/** True when a specifier resolves through a configured path alias (local code, not npm). */
export function isAliasSpecifier(spec: string, aliasPrefixes: string[]): boolean {
  for (const prefix of aliasPrefixes) {
    if (prefix.endsWith('/')) {
      if (spec.startsWith(prefix)) return true;
    } else if (spec === prefix || spec.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

async function pathExists(abs: string): Promise<boolean> {
  try {
    await fs.stat(abs);
    return true;
  } catch {
    return false;
  }
}

/** Bounded recursive walk for code files (skips node_modules/.git/dist).
 * R2-P1-S13-L6: Dirent type checks are both false for a symlink, so a
 * symlinked code file — or a whole symlinked directory — was never
 * scanned and a beyond-react import hiding behind it was missed.
 * Symlinks are followed only when they canonicalize inside the session
 * dir, and each canonical directory is walked once (a link loop would
 * otherwise recurse forever: the file cap alone cannot stop a loop
 * through directories that hold no code files). */
async function listCodeFiles(dir: string, budget = MAX_SCAN_FILES): Promise<string[]> {
  const out: string[] = [];
  const seenDirs = new Set<string>();
  let dirsSeen = 0;
  const walk = async (d: string): Promise<void> => {
    if (out.length >= budget) return;
    // R2-P3-S13-L2: directory budget like hasTsxFile's.
    if (dirsSeen >= MAX_SCAN_DIRS) return;
    const canon = canonicalizePath(d);
    if (seenDirs.has(canon)) return;
    seenDirs.add(canon);
    dirsSeen++;
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= budget) return;
      const abs = path.join(d, e.name);
      if (e.isSymbolicLink()) {
        if (!canonicalInside(dir, abs)) continue;
        let st: import('fs').Stats;
        try {
          st = await fs.stat(abs);
        } catch {
          continue; // broken link — nothing to scan or traverse
        }
        if (st.isDirectory()) {
          if (SKIP_DIRS.has(e.name)) continue;
          // R2-P2-S13-L13: a symlink with any other name pointing at
          // node_modules/.git/dist (inside the session, so it passes
          // the canonical check) must not be traversed — it fills
          // the scan budget with dependency files.
          // R2-P3-S13-L2: compare EVERY canonical segment relative
          // to the session, not just the basename — an alias to a
          // SUBdirectory (deps -> node_modules/react, basename
          // `react`) slipped past the basename check.
          const relSegs = path.relative(canonicalizePath(dir), canonicalizePath(abs)).split(path.sep);
          if (relSegs.some((seg) => SKIP_DIRS.has(seg))) continue;
          await walk(abs);
        } else if (st.isFile() && CODE_EXTENSIONS.has(path.extname(e.name).toLowerCase())) {
          out.push(abs);
        }
        continue;
      }
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        await walk(abs);
      } else if (e.isFile() && CODE_EXTENSIONS.has(path.extname(e.name).toLowerCase())) {
        out.push(abs);
      }
    }
  };
  await walk(dir);
  return out;
}

/**
 * Full discriminator verdict. Precedence: package.json > vite.config.*
 * > beyond-react import > none. Never throws for a missing/unreadable
 * session dir — that simply yields no signal.
 */
export async function npmProjectSignal(sessionDir: string): Promise<NpmProjectSignal> {
  const none: NpmProjectSignal = { isRealNpmProject: false, reason: 'none', beyondReactImports: [] };
  if (!sessionDir) return none;
  if (await pathExists(path.join(sessionDir, 'package.json'))) {
    return { isRealNpmProject: true, reason: 'package-json', beyondReactImports: [] };
  }
  return npmProjectSignalExcludingPackageJson(sessionDir);
}

/**
 * The discriminator WITHOUT signal (c) (audit fix H2): vite.config.*
 * or a beyond-react import in code only — a package.json on disk must
 * NOT count. `ensureScaffold` uses this for the stub path, where the
 * stub package.json itself would otherwise satisfy (c) and let a
 * Sandpack session's install stub merge the full template.
 */
export async function npmProjectSignalExcludingPackageJson(sessionDir: string): Promise<NpmProjectSignal> {
  const none: NpmProjectSignal = { isRealNpmProject: false, reason: 'none', beyondReactImports: [] };
  if (!sessionDir) return none;
  for (const name of VITE_CONFIG_BASENAMES) {
    if (await pathExists(path.join(sessionDir, name))) {
      return { isRealNpmProject: true, reason: 'vite-config', beyondReactImports: [] };
    }
  }
  const found = new Set<string>();
  let files: string[] = [];
  try {
    files = await listCodeFiles(sessionDir);
  } catch {
    return none;
  }
  const aliasPrefixes = await loadAliasPrefixes(sessionDir);
  for (const f of files) {
    let head: string;
    try {
      // R2-P2-S13-M7: read at most MAX_HEAD_BYTES from disk — the old
      // readFile buffered the whole file (tens of MB for a bundle)
      // and sliced afterwards, so the documented bound was fiction.
      const handle = await fs.open(f, 'r');
      try {
        const buf = Buffer.alloc(MAX_HEAD_BYTES);
        const { bytesRead } = await handle.read(buf, 0, MAX_HEAD_BYTES, 0);
        head = buf.subarray(0, bytesRead).toString('utf-8');
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      continue;
    }
    for (const spec of extractImportSpecifiers(head)) {
      if (isAliasSpecifier(spec, aliasPrefixes)) continue;
      const root = barePackageRoot(spec);
      if (!root) continue;
      if (SANDPACK_IMPLICIT_PACKAGES.has(root)) continue;
      if (NODE_BUILTINS.has(root)) continue;
      found.add(root);
    }
  }
  if (found.size > 0) {
    return { isRealNpmProject: true, reason: 'beyond-react-import', beyondReactImports: [...found].sort() };
  }
  return none;
}

/** Convenience boolean form of {@link npmProjectSignal}. */
export async function isRealNpmProject(sessionDir: string): Promise<boolean> {
  return (await npmProjectSignal(sessionDir)).isRealNpmProject;
}
