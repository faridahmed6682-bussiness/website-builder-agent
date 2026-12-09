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
 *       proves npm intent. The Sandpack deployer prompt tells the model
 *       to write package.json + index.html + src/index.css +
 *       src/main.tsx + src/App.tsx (websiteDeployer.ts:430-440) — it
 *       never asks for vite.config.ts, so a Sandpack session has none
 *       unless the template put it there (in which case package.json
 *       exists too — signal (c) — because the template writes
 *       package.json first). A vite.config.* with no package.json can
 *       only be coder-written, and it only makes sense for a Vite dev
 *       server / npm build, never for Sandpack (which ignores it).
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
 * Import graph: this module imports ONLY node builtins, so both
 * geminiService.ts and ensureScaffold.ts can import it without a
 * cycle (ensureScaffold.ts currently imports nothing from
 * geminiService.ts; geminiService.ts already imports projectTypeCheck.ts
 * and ensureScaffold.ts). The two-element implicit set below mirrors
 * projectTypeCheck.ts SANDPACK_IMPLICIT_PACKAGES (kept local so this
 * module stays dependency-free instead of pulling ts-morph in through
 * projectTypeCheck.ts); the builtins list mirrors its NODE_BUILTINS.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

/** Packages the in-browser Sandpack runtime resolves itself — see header. */
export const SANDPACK_IMPLICIT_PACKAGES = new Set(['react', 'react-dom']);

const VITE_CONFIG_BASENAMES = new Set(['vite.config.ts', 'vite.config.js', 'vite.config.mjs']);

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);
/** Same bounds the existing gate scans use: first 50 files, 8KB head each. */
const MAX_SCAN_FILES = 50;
const MAX_HEAD_BYTES = 8192;

/** Node builtins — a `from 'fs'` import is not an npm dependency. */
const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'console', 'crypto', 'dgram',
  'dns', 'events', 'fs', 'http', 'http2', 'https', 'module', 'net', 'os',
  'path', 'perf_hooks', 'process', 'querystring', 'readline', 'stream',
  'string_decoder', 'timers', 'tls', 'tty', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib',
]);

export type NpmSignalReason = 'package-json' | 'vite-config' | 'beyond-react-import' | 'none';

export interface NpmProjectSignal {
  /** True when the session needs server-side npm treatment. */
  isRealNpmProject: boolean;
  reason: NpmSignalReason;
  /** Sorted unique bare-package roots beyond react/react-dom found in code (empty unless reason is 'beyond-react-import'). */
  beyondReactImports: string[];
}

const IMPORT_SPEC_RE = /(?:from\s+|import\s+|require\(\s*|import\(\s*)['"]([^'"]+)['"]/g;

/** Bare-specifier package root (`@scope/name` keeps both segments), or null for relative/absolute/builtin specifiers. */
export function barePackageRoot(spec: string): string | null {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#')) return null;
  if (spec.startsWith('node:')) return null;
  const parts = spec.split('/');
  if (spec.startsWith('@')) return parts.length >= 2 && parts[0] !== '' && parts[1] !== '' ? `${parts[0]}/${parts[1]}` : null;
  return parts[0] ?? null;
}

async function pathExists(abs: string): Promise<boolean> {
  try {
    await fs.stat(abs);
    return true;
  } catch {
    return false;
  }
}

/** Bounded recursive walk for code files (skips node_modules/.git/dist). */
async function listCodeFiles(dir: string, budget = MAX_SCAN_FILES): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    if (out.length >= budget) return;
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= budget) return;
      const abs = path.join(d, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        await walk(abs);
      } else if (e.isFile() && CODE_EXTENSIONS.has(path.extname(e.name))) {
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
  for (const f of files) {
    let head: string;
    try {
      head = (await fs.readFile(f, 'utf-8')).slice(0, MAX_HEAD_BYTES);
    } catch {
      continue;
    }
    IMPORT_SPEC_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = IMPORT_SPEC_RE.exec(head)) !== null) {
      const root = barePackageRoot(m[1]);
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
