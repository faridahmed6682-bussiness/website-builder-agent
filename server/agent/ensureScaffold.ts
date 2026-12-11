/**
 * Scaffold guarantee — BUILD-VERIFY-FAILURES-PLAN §1 step 3 + §3 step 1
 * (merged: implement ONCE, share it).
 *
 * Live failure (2026-12-06): the planner asked for scaffold files, the
 * plan normaliser dropped the bare names (`package.json`,
 * `vite.config.ts`, `tsconfig.json`), no coder ever saw them, and no
 * later check noticed — so `npm install` ran with no `package.json` in
 * the session dir, npm walked up to the repo root, and the installs
 * polluted the site repo while the session stayed empty.
 *
 * This module is the one model-independent backstop for that cascade:
 *
 * - `ensureScaffold` (orchestrator path): for a REAL NPM
 *   React/TypeScript session whose `package.json` is absent, generate
 *   the scaffold from the versioned template in
 *   `server/agent/scaffold/react-vite/` (never model-generated, never
 *   overwriting an existing file). The gate fires only when the plan is
 *   React (plan text mentions React / `.tsx`, or a `.tsx` file is
 *   already on disk) AND the session shows an npm signal
 *   (`isRealNpmProject`: a beyond-react import, a coder-written
 *   vite.config.*, or an existing package.json) AND `package.json` is
 *   absent. A Sandpack-only React session (.tsx files, react/react-dom
 *   imports only) is a no-op — it compiles in-browser and must not
 *   gain a template bundle. A plain-HTML plan is a no-op, and a session
 *   that already owns a real `package.json` keeps its own scaffold story.
 *   GAP-B (2026-12-10): a minimal/stub `package.json` counts as
 *   STILL-MISSING. The install path writes a minimal stub
 *   (`ensureMinimalPackageJson`) when the session is not yet provably
 *   React; if the model then writes `.tsx` files, the old
 *   presence-only gate saw `package.json` and skipped, so the session
 *   never got vite.config.ts / tsconfig.json / scripts and `run_build`
 *   failed with "no build script". A stub is now detected
 *   (`isMinimalPackageJson`, or an install-grown stub —
 *   `isInstallGrownStub`) and the template is MERGED in: declared
 *   dependencies are preserved, template scripts / devDependencies /
 *   fields are added only where absent, and the other template files
 *   are created only if absent. A real `package.json` (scripts,
 *   devDependencies, non-0.0.0 version, or deps with no install
 *   fingerprint) is still never touched. Audit fix H2 (2026-12-10):
 *   a stub merges ONLY when the session also shows an npm signal
 *   excluding package.json-exists (vite.config.* or a beyond-react
 *   import) — a Sandpack session's install stub must not gain the
 *   template bundle. Audit fix M1: script-only stubs and
 *   lockfile-less grown stubs (with node_modules evidence) also
 *   count as stubs; a renamed stub stays unmerged (see
 *   `isInstallGrownStub`).
 * - `ensureScaffoldForInstall` (install path): before `npm install`
 *   runs, the session dir must own a `package.json` or npm walks up to
 *   the repo root. Template first when the session is a real-npm React
 *   project; the minimal `{ "dependencies": {} }` `package.json` is the
 *   fallback ONLY when no template applies — including Sandpack-only
 *   React sessions, where the model explicitly asked for an install and
 *   the minimal file is exactly the npm prefix the install needs.
 * - `verifyInstalledPackages` (post-install): never report success on
 *   exit code alone again — every installed name must exist under the
 *   session `node_modules` AND be declared in the session `package.json`.
 * - `note/take/clearSerialScaffoldPlan`: the serial-path stash. When
 *   `omo_coordinate` falls back to the serial path (parallel build did
 *   not run), the plan text is stashed here and the scaffold check runs
 *   at turn end, after the main agent's own writes have landed.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalizePath, canonicalInside } from './pathSafety.ts';
import { isRealNpmProject, npmProjectSignalExcludingPackageJson } from './npmProjectSignal.ts';

export interface EnsureScaffoldResult {
  /** True when the session is a React/TypeScript project (gate fired). */
  isReact: boolean;
  /** Template files created by this call (relative paths, never overwrites). */
  created: string[];
  /** Template files already present on disk (skipped, not overwritten). */
  skippedExisting: string[];
  /** R2-P1-S13-L2: relative name of the corrupt package.json that was
   * backed aside (e.g. `package.json.corrupt`) so the template could
   * be written; absent when nothing was corrupt. */
  corruptPackageJsonBackedUp?: string;
  /** R2-P2-S13-M4: template files NOT written because their target
   * canonicalizes outside the session (symlinked src/ or a broken
   * symlink target) — skipped and reported, never written through. */
  refusedOutside?: string[];
}

export interface EnsureScaffoldOptions {
  sessionDir: string;
  sessionId: string;
  /** Planner PARTS/architecture text; the React signal may also come from `.tsx` files on disk. */
  planText?: string;
  /** Template dir override (tests). Defaults to `server/agent/scaffold/react-vite/`. */
  templateDir?: string;
  /** R2-P3-S13-L6: fired the moment a corrupt package.json is backed
   * aside, BEFORE the template read/write loop can throw — the
   * result-field surfacing alone lost the note on the failure path
   * (the file was already renamed, callers discarded the throw, and
   * the retry never mentioned the set-aside dependencies). */
  onCorruptBackup?: (backupName: string) => void;
}

/** The scaffold bundle (`package.json` is the gate, but M5 writes it LAST — see ensureScaffold).
 * Template tsconfig note: `noUnusedLocals` / `noUnusedParameters` are
 * deliberately false (unlike the stock Vite template) — coder-written
 * code often leaves an unused import behind, and the scaffold must not
 * be the thing that fails the build; compile_applet is the type gate. */
// L14: src/vite-env.d.ts ships too — without the vite/client ambient
// types, asset imports and import.meta.env fail the template's own
// `tsc --noEmit` build half.
const TEMPLATE_FILES = ['package.json', 'vite.config.ts', 'tsconfig.json', 'index.html', 'src/main.tsx', 'src/App.tsx', 'src/index.css', 'src/vite-env.d.ts'] as const;

const TEMPLATE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'scaffold',
  'react-vite',
);

const SESSION_ID_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Resolve the owned session project dir for a session id, or null when
 * the id is unsafe. Mirrors `ownedSessionProjectDir`'s id rule
 * (geminiService.ts) without the ownership check — callers in the
 * orchestrator already run inside the owned turn.
 */
export function sessionDirFor(sessionId: string | undefined): string | null {
  if (!sessionId || !SESSION_ID_RE.test(sessionId)) return null;
  return path.join(process.cwd(), 'projects', sessionId);
}

async function pathExists(abs: string): Promise<boolean> {
  try {
    await fs.stat(abs);
    return true;
  } catch {
    return false;
  }
}

/** R2-P2-S13-M4: existence via lstat — a broken symlink EXISTS as a
 * foreign entry even though stat() follows it to ENOENT. Template
 * targets and backup names must use this, never pathExists. */
async function lstatExists(abs: string): Promise<boolean> {
  try {
    await fs.lstat(abs);
    return true;
  } catch {
    return false;
  }
}

/** Bounded recursive walk (skips node_modules/.git/dist) for any `.tsx` file.
 * L7: the budget counts DIRECTORIES visited, not entries — a directory's
 * entries are already listed by its parent's readdir, so counting every
 * file against a 200 budget false-negatived React sessions with >200
 * files before the first `.tsx` in walk order. A `.tsx` file is reported
 * the moment it is seen, regardless of the budget. */
async function hasTsxFile(dir: string, budget = 200): Promise<boolean> {
  let dirsSeen = 0;
  // R2-P1-S13-L5: Dirent isFile()/isDirectory() are both false for a
  // symlink, so a symlinked .tsx file — or a whole symlinked src/
  // directory — was silently ignored and the session misclassified as
  // non-React. Symlinks are followed only when they canonicalize
  // inside the session dir (a link escaping it is never traversed),
  // and each canonical directory is walked once (a link loop would
  // otherwise recurse until the budget is spent).
  const seenDirs = new Set<string>();
  const walk = async (d: string): Promise<boolean> => {
    if (dirsSeen >= budget) return false;
    const canon = canonicalizePath(d);
    if (seenDirs.has(canon)) return false;
    seenDirs.add(canon);
    dirsSeen++;
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      const abs = path.join(d, e.name);
      if (e.isSymbolicLink()) {
        if (!canonicalInside(dir, abs)) continue;
        let st: import('fs').Stats;
        try {
          st = await fs.stat(abs);
        } catch {
          continue; // broken link — nothing to count or traverse
        }
        if (st.isFile() && e.name.toLowerCase().endsWith('.tsx')) return true;
        if (st.isDirectory()) {
          if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist') continue;
          // R2-P2-S13-L13: a differently-named symlink alias to
          // node_modules/.git/dist inside the session is not traversed.
          // R2-P3-S13-L2: every canonical segment relative to the
          // session counts, not just the basename — an alias to a
          // SUBdirectory (deps -> node_modules/react) slipped past.
          const relSegs = path.relative(canonicalizePath(dir), canonicalizePath(abs)).split(path.sep);
          if (relSegs.includes('node_modules') || relSegs.includes('.git') || relSegs.includes('dist')) continue;
          if (await walk(abs)) return true;
        }
        continue;
      }
      if (e.isFile() && e.name.toLowerCase().endsWith('.tsx')) return true;
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist') continue;
        if (await walk(path.join(d, e.name))) return true;
      }
    }
    return false;
  };
  return walk(dir);
}

/**
 * React signal (plan §1 step 3): the plan mentions React, names a `.tsx`
 * file (e.g. `src/main.tsx`), or a `.tsx` file is already written on disk.
 */
export async function isReactSession(sessionDir: string, planText?: string): Promise<boolean> {
  if (planText && (/\breact\b/i.test(planText) || /\.tsx\b/i.test(planText))) return true;
  return hasTsxFile(sessionDir);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** A section (`dependencies` / `scripts` / `devDependencies`) counts as empty when absent or an empty object. */
function isEmptySection(v: unknown): boolean {
  return v === undefined || (isRecord(v) && Object.keys(v).length === 0);
}

/** Parse a JSON object file, or null when absent / unparseable / not an object. */
async function readJsonObject(abs: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(abs, 'utf-8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * R2-P1-S13-L2: a corrupt (unparseable / non-object) `package.json`
 * used to read as "real, don't touch" — the creation loop then saw it
 * exists and skipped it, so the session stayed unbuildable with no
 * repair and no diagnostic. Back it aside as `package.json.corrupt`
 * (first free `package.json.corrupt[.N]` name — never silently delete
 * user content, including an earlier backup) so the scaffold can write
 * a fresh one. Returns the backup's relative name, or null when the
 * file is absent or parses fine.
 */
async function backAsideCorruptPackageJson(sessionDir: string): Promise<string | null> {
  const pkgPath = path.join(sessionDir, 'package.json');
  // R2-P3-S13-M3: lstat, not stat — a BROKEN symlink named
  // package.json is corrupt too (readJsonObject returns null), but
  // pathExists follows it to ENOENT and reported it absent, so it
  // was never backed aside and no anchor could be written. Renaming
  // the link itself never touches its (missing/outside) target.
  if (!(await lstatExists(pkgPath))) return null;
  if ((await readJsonObject(pkgPath)) !== null) return null;
  let backup = path.join(sessionDir, 'package.json.corrupt');
  for (let n = 1; await lstatExists(backup); n++) {
    backup = path.join(sessionDir, `package.json.corrupt.${String(n)}`);
  }
  await fs.rename(pkgPath, backup);
  return path.basename(backup);
}

/**
 * GAP-B stub detector (pristine stub): true only for the exact shape
 * `minimalPackageJson` writes — `{ name: <sessionId>, private: true,
 * version: "0.0.0", dependencies: {} }` — with no scripts and no
 * devDependencies. Every conjunct is load-bearing against false
 * positives on a real package.json:
 *
 * - `name === sessionId`: a package.json written for any other project
 *   (or renamed by the model) is never a stub.
 * - `private === true` + `version === "0.0.0"`: the writer's exact
 *   markers; a published/versioned package never matches.
 * - `dependencies` empty, `scripts` empty, `devDependencies` empty:
 *   any declared dependency, any script, or any devDependency means
 *   the file carries real content of its own and is NOT a pristine
 *   stub (a stub that gained dependencies through `npm install` is
 *   the separate `isInstallGrownStub` case, which needs the install
 *   fingerprint below — content alone cannot tell it apart from a
 *   hand-written package.json with deps; a stub that gained only a
 *   non-build script is the separate `isScriptOnlyStub` case, which
 *   additionally needs no scaffold config file on disk — see there).
 */
export function isMinimalPackageJson(pkg: unknown, sessionId: string): boolean {
  if (!isRecord(pkg)) return false;
  if (pkg.name !== sessionId) return false;
  if (pkg.private !== true) return false;
  if (pkg.version !== '0.0.0') return false;
  if (!isEmptySection(pkg.dependencies)) return false;
  if (!isEmptySection(pkg.scripts)) return false;
  if (!isEmptySection(pkg.devDependencies)) return false;
  return true;
}

/** True when a package.json carries a non-empty `build` script (the VER-H1 definition). */
function hasBuildScript(pkg: Record<string, unknown>): boolean {
  const scripts = isRecord(pkg.scripts) ? pkg.scripts : null;
  return !!scripts && typeof scripts.build === 'string' && scripts.build.trim().length > 0;
}

/** True when a package.json carries any script at all. */
function hasAnyScript(pkg: Record<string, unknown>): boolean {
  return isRecord(pkg.scripts) && Object.keys(pkg.scripts).length > 0;
}

/** Scaffold config files whose presence proves the session already owns its own scaffold story. */
const SCAFFOLD_CONFIG_FILES = ['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.mts', 'vite.config.cts', 'vite.config.cjs', 'tsconfig.json'] as const;

async function hasScaffoldConfigFile(sessionDir: string): Promise<boolean> {
  for (const name of SCAFFOLD_CONFIG_FILES) {
    if (await pathExists(path.join(sessionDir, name))) return true;
  }
  return false;
}

/**
 * Audit fix M1(a) — script-only stub: a pristine stub the model added
 * a script to (e.g. `"dev": "vite"`). The pristine detector rejects
 * any script and the grown detector rejects any script too, so the
 * session stayed shadowed. A stub with scripts is still a stub when
 * it has NO build script (a build script is real content of its own —
 * the template's merge would never need to add one) AND no scaffold
 * config file on disk (a vite.config file or tsconfig.json next to the
 * scripts means a hand-written Vite project, not a stub — merging
 * would inject the template tsconfig and flip it to strict mode).
 * Deps/devDeps must still be empty here: a scripted stub that also
 * gained dependencies is the `isInstallGrownStub` case below.
 */
export async function isScriptOnlyStub(
  sessionDir: string,
  pkg: unknown,
  sessionId: string,
): Promise<boolean> {
  if (!isRecord(pkg)) return false;
  if (pkg.name !== sessionId) return false;
  if (pkg.private !== true) return false;
  if (pkg.version !== '0.0.0') return false;
  if (!isEmptySection(pkg.dependencies)) return false;
  if (!isEmptySection(pkg.devDependencies)) return false;
  if (!hasAnyScript(pkg)) return false;
  if (hasBuildScript(pkg)) return false;
  if (await hasScaffoldConfigFile(sessionDir)) return false;
  return true;
}

/** True when at least one declared dep/devDep is installed under the session node_modules. */
async function anyDeclaredDepInstalled(
  sessionDir: string,
  pkg: Record<string, unknown>,
): Promise<boolean> {
  for (const section of ['dependencies', 'devDependencies'] as const) {
    const rec = pkg[section];
    if (!isRecord(rec)) continue;
    for (const name of Object.keys(rec)) {
      if (await pathExists(path.join(sessionDir, 'node_modules', ...name.split('/'), 'package.json'))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * GAP-B grown-stub detector: a minimal stub that has since gained
 * dependencies through `npm install` (the serial-path shadowing
 * route — install runs before any `.tsx` exists, the stub is written,
 * npm records the installed package in `dependencies`).
 *
 * Same stub-shape conjuncts as `isMinimalPackageJson` (name /
 * private / version / no scripts) but with NON-EMPTY `dependencies`
 * and/or `devDependencies` — growth may land in either section:
 * `install_applet_package` with `IsDevDependency` installs with `-D`,
 * so a stub can grow devDependencies only — plus the install
 * fingerprint that keeps this from ever matching a hand-written
 * package.json with deps: `npm install` writes `package-lock.json`
 * whose root entry (`packages[""]`) mirrors the package.json it
 * installed from, so the lockfile root must name this session at
 * version `0.0.0` (lockfileVersion 1 has no `packages` map — there
 * the lockfile's own top-level name/version is the root entry). A
 * model/user-written package.json with dependencies and no such
 * lockfile (the pre-existing test-scaffold-generation test 5 fixture)
 * returns false and is left alone.
 *
 * Audit fixes on this detector (2026-12-10):
 * - M1(a): scripts no longer reject outright — a stub with scripts
 *   is still a stub when it has no BUILD script and no scaffold
 *   config file on disk (the merge adds the missing pieces and the
 *   existing scripts win per-key). A build script still rejects.
 * - M1(b): a missing lockfile no longer rejects outright — when the
 *   lockfile was deleted (or `--no-package-lock` was used), install
 *   evidence on disk takes its place: at least one declared dep
 *   present under `node_modules`. NOTE the literal audit wording
 *   ("grown when name/version/private match and no scripts") would
 *   also match the pinned hand-written fixtures (test-scaffold-
 *   generation test 5: same markers, deps, no lockfile, no
 *   node_modules), so the node_modules evidence is the load-bearing
 *   distinguisher here — a hand-written package.json with deps and
 *   no lockfile AND no installed deps stays untouched.
 * - L1: the v1 top-level fallback is gated on the ABSENCE of a
 *   `packages` map — a v2/v3 lockfile whose `packages[""]` names
 *   another session is decisive and no longer falls through to the
 *   top-level name/version.
 * - M1(c) NOT fixed, deliberately: a stub RENAMED by the model (name
 *   changed, deps + matching lockfile) cannot be distinguished from
 *   a hand-written package.json that was npm-installed — both have
 *   matching name/version `0.0.0`/private/no-scripts plus a
 *   consistent lockfile root. The `name === sessionId` conjunct is
 *   the only writer fingerprint left, so a renamed stub stays
 *   unmerged rather than risk merging into a hand-written project.
 */
export async function isInstallGrownStub(
  sessionDir: string,
  pkg: unknown,
  sessionId: string,
): Promise<boolean> {
  if (!isRecord(pkg)) return false;
  if (pkg.name !== sessionId) return false;
  if (pkg.private !== true) return false;
  if (pkg.version !== '0.0.0') return false;
  // M1(a): a build script is real content; other scripts are tolerated
  // only when the session has no scaffold config file of its own.
  if (hasBuildScript(pkg)) return false;
  if (hasAnyScript(pkg) && (await hasScaffoldConfigFile(sessionDir))) return false;
  // Growth may land in `dependencies` (plain install) or in
  // `devDependencies` (`install_applet_package` with IsDevDependency /
  // `-D`) — either counts, but at least one section must be non-empty:
  // an untouched stub is the pristine case, not this one.
  const hasDeps = isRecord(pkg.dependencies) && Object.keys(pkg.dependencies).length > 0;
  const hasDevDeps = isRecord(pkg.devDependencies) && Object.keys(pkg.devDependencies).length > 0;
  if (!hasDeps && !hasDevDeps) return false;
  const lock = await readJsonObject(path.join(sessionDir, 'package-lock.json'));
  if (!lock) {
    // M1(b): no lockfile — install evidence on disk instead. A
    // hand-written package.json with deps and neither a lockfile nor
    // installed deps returns false (test-scaffold-generation test 5).
    return anyDeclaredDepInstalled(sessionDir, pkg);
  }
  const root = isRecord(lock.packages) ? lock.packages[''] : undefined;
  if (isRecord(root) && root.name === sessionId && root.version === '0.0.0') return true;
  // L1: lockfileVersion 1 (npm ≤6 / --lockfile-version=1): no
  // `packages` map — the root entry is the lockfile's own top-level
  // name/version. When a `packages` map IS present it is
  // authoritative, so a non-matching root returns false here instead
  // of falling through to the top-level name/version.
  if (isRecord(lock.packages)) return false;
  return lock.name === sessionId && lock.version === '0.0.0';
}

/**
 * GAP-B template merge for a stub `package.json`: start from the
 * existing (stub) object and add template fields only where absent —
 * never clobber an existing value. `dependencies` / `devDependencies` /
 * `scripts` merge per-key with the existing entries winning, so an
 * already-installed dependency (and its installed version) survives
 * and the template's react / react-dom / vite / typescript / scripts
 * fill in around it. Fields the template does not know (a hand-added
 * `type`, custom top-level keys) are preserved untouched.
 */
export function mergeTemplatePackageJson(
  existing: Record<string, unknown>,
  template: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, templateValue] of Object.entries(template)) {
    if (key === 'dependencies' || key === 'devDependencies' || key === 'scripts') {
      const existingSection = isRecord(merged[key]) ? (merged[key] as Record<string, unknown>) : {};
      const templateSection = isRecord(templateValue) ? templateValue : {};
      merged[key] = { ...templateSection, ...existingSection };
    } else if (!(key in merged)) {
      merged[key] = templateValue;
    }
  }
  return merged;
}

/**
 * R2-P2-S13-M5: recognisably the template/merged package.json this
 * module itself wrote (name = session, private, 0.0.0, type module,
 * the template build script, vite+typescript devDeps, react deps).
 * A session carrying one but missing template files is a
 * half-finished scaffold (an older run failed after writing
 * package.json) — ensureScaffold completes the missing files instead
 * of no-oping forever. A hand-written package.json that merely has
 * deps/scripts does not match and keeps its own scaffold story.
 */
function isTemplateLikePackageJson(pkg: Record<string, unknown>, sessionId: string): boolean {
  if (pkg.name !== sessionId || pkg.private !== true || pkg.version !== '0.0.0') return false;
  if (pkg.type !== 'module') return false;
  const scripts = isRecord(pkg.scripts) ? pkg.scripts : null;
  if (!scripts || scripts.build !== 'tsc --noEmit && vite build') return false;
  const deps = isRecord(pkg.dependencies) ? pkg.dependencies : null;
  const devDeps = isRecord(pkg.devDependencies) ? pkg.devDependencies : null;
  if (!deps || !('react' in deps) || !('react-dom' in deps)) return false;
  if (!devDeps || !('vite' in devDeps) || !('typescript' in devDeps)) return false;
  return true;
}

/**
 * Template-or-nothing scaffold step (orchestrator path). No-op for a
 * non-React plan and for a session that already has a real
 * `package.json`; never overwrites an existing file. Gap A: also a no-op for a
 * Sandpack-only React session — the React half (isReactSession) holds
 * but the npm half (isRealNpmProject) does not, so no template bundle
 * is injected into a session that compiles in-browser. `isReact` stays
 * true for such a session (it IS React); only `created` is empty, and
 * all three orchestrator call sites consume `created` only.
 * GAP-B: a minimal/stub `package.json` (pristine, or install-grown) counts as
 * still-missing — the template is merged into it (see
 * `mergeTemplatePackageJson`) and the remaining template files are
 * created where absent. A merged `package.json` is reported in
 * `created`: its template content (scripts / devDependencies) is new
 * scaffold content, and callers route `created` into writtenFiles /
 * mutatedFiles / file_modified events.
 */
export async function ensureScaffold(opts: EnsureScaffoldOptions): Promise<EnsureScaffoldResult> {
  const { sessionDir, sessionId, planText } = opts;
  const templateDir = opts.templateDir ?? TEMPLATE_DIR;
  const isReact = await isReactSession(sessionDir, planText);
  if (!isReact) return { isReact: false, created: [], skippedExisting: [] };
  // The gate is `package.json` absence — EXCEPT a stub counts as
  // still-missing (GAP-B): a session that already owns a REAL
  // package.json has its own scaffold story and is not second-guessed.
  const pkgPath = path.join(sessionDir, 'package.json');
  const existingPkg = await readJsonObject(pkgPath);
  const isStub =
    existingPkg !== null &&
    (isMinimalPackageJson(existingPkg, sessionId) ||
      (await isScriptOnlyStub(sessionDir, existingPkg, sessionId)));
  const isGrownStub =
    existingPkg !== null && !isStub && (await isInstallGrownStub(sessionDir, existingPkg, sessionId));
  // M5: a template-like package.json with missing template files is
  // a half-scaffold — fall through and complete it (missing files
  // only, package.json itself is skipped as existing below).
  const isTemplateLike =
    existingPkg !== null && !isStub && !isGrownStub && isTemplateLikePackageJson(existingPkg, sessionId);
  if (existingPkg !== null && !isStub && !isGrownStub && !isTemplateLike) {
    const skippedExisting: string[] = [];
    for (const rel of TEMPLATE_FILES) {
      if (await lstatExists(path.join(sessionDir, rel))) skippedExisting.push(rel);
    }
    return { isReact: true, created: [], skippedExisting };
  }
  // Audit fix H2 (preferred fix): a stub package.json satisfies npm
  // signal (c) (package.json-exists) on its own, so the old gate let
  // ANY stub merge the full template — including a Sandpack session's
  // install stub, whose merged template tsconfig (strict:true) flips
  // Sandpack compile/lint to strict mode and whose merged build
  // script trips VER-H1, abandoning Sandpack verification. A stub
  // therefore needs an npm signal EXCLUDING package.json-exists: a
  // vite.config.* on disk or a beyond-react import in code. The Gap B
  // serial-shadow case still merges (it imports is-odd). The
  // alternative (merge only dependencies/devDependencies into the
  // stub) was not needed.
  if (
    (isStub || isGrownStub) &&
    !(await npmProjectSignalExcludingPackageJson(sessionDir)).isRealNpmProject
  ) {
    return { isReact: true, created: [], skippedExisting: [] };
  }
  // Gap A (Sandpack discriminator): a React session with no npm signal
  // (react/react-dom imports only, no vite.config.*, no package.json)
  // is a Sandpack session — do not inject the npm template bundle.
  if (!(await isRealNpmProject(sessionDir))) {
    return { isReact: true, created: [], skippedExisting: [] };
  }
  const created: string[] = [];
  const skippedExisting: string[] = [];
  // R2-P1-S13-L2: a package.json that exists but does not parse is
  // corrupt, not real — back it aside now that the gates have passed
  // and the template is actually about to be written (a corrupt file
  // in a session that gets no template stays untouched, as before).
  let corruptPackageJsonBackedUp: string | undefined;
  // M3: lstatExists — a broken-symlink package.json is backed aside
  // like any other corrupt manifest so the template can be written.
  if (existingPkg === null && (await lstatExists(pkgPath))) {
    corruptPackageJsonBackedUp = (await backAsideCorruptPackageJson(sessionDir)) ?? undefined;
    // L6: surface NOW, before the write loop can throw and lose it.
    if (corruptPackageJsonBackedUp) opts.onCorruptBackup?.(corruptPackageJsonBackedUp);
  }
  // The merge needs the template package.json parsed (name placeholder
  // resolved). Read it once; a failure throws and the callers are
  // fail-soft, same as a template read failure on the absent path.
  // R2-P1-S13-L1: the merge branch used to splice the raw id into the
  // template JSON — the same defect round-1 L4 fixed on the copy path
  // one line away. Use the same quoted-placeholder replacement with a
  // JSON.stringify replacer here.
  const templatePkg: Record<string, unknown> | null =
    isStub || isGrownStub
      ? (JSON.parse(
          (await fs.readFile(path.join(templateDir, 'package.json'), 'utf-8')).replaceAll('"__SESSION_ID__"', () => JSON.stringify(sessionId)),
        ) as Record<string, unknown>)
      : null;
  const refusedOutside: string[] = [];
  // R2-P2-S13-M5: package.json is written LAST. It used to be first
  // (it is the gate), so a failure on a later template file left a
  // real-looking package.json and every retry no-oped, permanently
  // half-scaffolded. Now a mid-run failure leaves no (or a stub)
  // package.json and the retry completes the missing files.
  const writeOrder = [...TEMPLATE_FILES.filter((rel) => rel !== 'package.json'), 'package.json'] as const;
  for (const rel of writeOrder) {
    const target = path.join(sessionDir, rel);
    const isMerge = rel === 'package.json' && (isStub || isGrownStub) && templatePkg !== null;
    // R2-P2-S13-M4: confinement + foreign-entry discipline. An
    // existing entry (lstat — including a broken symlink) is never
    // overwritten or written through; a target canonicalizing
    // outside the session (symlinked src/, broken-link target) is
    // refused and reported instead of redirecting the write.
    if (!isMerge && (await lstatExists(target))) {
      // An existing entry that resolves outside is refused, not
      // merely skipped — the report must name the confinement hit.
      if (!canonicalInside(sessionDir, target)) refusedOutside.push(rel);
      else skippedExisting.push(rel);
      continue;
    }
    if (isMerge) {
      const lst = await fs.lstat(target).catch(() => null);
      if (lst?.isSymbolicLink()) {
        refusedOutside.push(rel);
        continue;
      }
    }
    if (!canonicalInside(sessionDir, target)) {
      refusedOutside.push(rel);
      continue;
    }
    let content: string;
    if (isMerge) {
      const merged = mergeTemplatePackageJson(existingPkg as Record<string, unknown>, templatePkg as Record<string, unknown>);
      content = `${JSON.stringify(merged, null, 2)}\n`;
    } else {
      content = await fs.readFile(path.join(templateDir, rel), 'utf-8');
      // L4: splice the id in as a JSON string, not raw text — a session id
      // containing `"`, `\` or a newline would otherwise produce invalid
      // package.json and break the install the scaffold exists to protect.
      // The placeholder sits INSIDE quotes in the template
      // (`"name": "__SESSION_ID__"`), so the QUOTED placeholder is what
      // gets replaced. The replacer function also keeps `$` sequences
      // in the id literal.
      if (rel === 'package.json') content = content.replaceAll('"__SESSION_ID__"', () => JSON.stringify(sessionId));
    }
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
    } catch (err) {
      // A broken-symlink ancestor inside the session makes mkdir fail
      // with EEXIST/ENOTDIR — that is a foreign entry, refused like
      // the outside case; any other mkdir failure is a real error
      // and throws so the retry path (M5) can complete later.
      let foreign = false;
      let ancestor = path.resolve(path.dirname(target));
      while (ancestor.startsWith(path.resolve(sessionDir)) && ancestor !== path.resolve(sessionDir)) {
        const lst = await fs.lstat(ancestor).catch(() => null);
        if (lst?.isSymbolicLink()) { foreign = true; break; }
        ancestor = path.dirname(ancestor);
      }
      if (!foreign) throw err;
      refusedOutside.push(rel);
      continue;
    }
    if (!canonicalInside(sessionDir, target)) {
      refusedOutside.push(rel);
      continue;
    }
    await fs.writeFile(target, content, 'utf-8');
    created.push(rel);
  }
  // Report in template order regardless of write order.
  const byTemplateOrder = (a: string, b: string): number =>
    TEMPLATE_FILES.indexOf(a as typeof TEMPLATE_FILES[number]) - TEMPLATE_FILES.indexOf(b as typeof TEMPLATE_FILES[number]);
  created.sort(byTemplateOrder);
  skippedExisting.sort(byTemplateOrder);
  return {
    isReact: true,
    created,
    skippedExisting,
    ...(corruptPackageJsonBackedUp ? { corruptPackageJsonBackedUp } : {}),
    ...(refusedOutside.length ? { refusedOutside } : {}),
  };
}

/** Minimal `package.json` — the install-path fallback only, never the orchestrator path. */
export function minimalPackageJson(sessionId: string): string {
  return `${JSON.stringify({ name: sessionId, private: true, version: '0.0.0', dependencies: {} }, null, 2)}\n`;
}

/** Write a minimal `package.json` if none exists. Returns true when it wrote one. */
export async function ensureMinimalPackageJson(sessionDir: string, sessionId: string): Promise<boolean> {
  const target = path.join(sessionDir, 'package.json');
  // M4: a broken symlink named package.json is a foreign entry, not
  // an absent file — never write through it to its outside target.
  if (await lstatExists(target)) return false;
  if (!canonicalInside(sessionDir, target)) return false;
  await fs.mkdir(sessionDir, { recursive: true });
  if (!canonicalInside(sessionDir, target)) return false;
  await fs.writeFile(target, minimalPackageJson(sessionId), 'utf-8');
  return true;
}

export type InstallScaffoldResult = 'template' | 'minimal' | 'exists' | 'refused';

/**
 * Install-path scaffold guarantee (§3 step 1): before `npm install`
 * runs, the session dir must own a `package.json` or npm walks up to
 * the nearest ancestor one (the repo root). Template first when the
 * session is a real-npm React project; minimal fallback only when no
 * template applies — including Sandpack-only React sessions, whose
 * ensureScaffold call returns no created files (gap A), so they land
 * here on the minimal `package.json` the install needs as its prefix.
 * A template read failure also falls back to minimal — an install must
 * never fail for want of a scaffold file.
 * GAP-B note: when a `package.json` already exists (even a stub) this
 * returns 'exists' without upgrading it — the install only needs a
 * package.json to anchor npm. Upgrading a stub to the full template
 * is `ensureScaffold`'s job and happens at the post-coder / serial
 * turn-end / verify scaffold checks, once the session is provably
 * React.
 */
export async function ensureScaffoldForInstall(
  sessionDir: string,
  sessionId: string,
): Promise<InstallScaffoldResult> {
  // R2-P1-S13-L2: 'exists' needs a PARSEABLE package.json, not merely
  // a present one — a corrupt file used to anchor npm here and the
  // install then failed with a parse error. A corrupt file falls
  // through: ensureScaffold repairs it (backs it aside, writes the
  // template) for a React session, and the minimal fallback below
  // does the same back-aside for any other session.
  if ((await readJsonObject(path.join(sessionDir, 'package.json'))) !== null) return 'exists';
  try {
    const res = await ensureScaffold({ sessionDir, sessionId });
    if (res.created.includes('package.json')) return 'template';
  } catch {
    /* template unreadable — fall through to the minimal fallback */
  }
  // A corrupt package.json that ensureScaffold did not repair (a
  // non-React session gets no template) still blocks npm: back it
  // aside so the minimal fallback below can write a parseable anchor.
  // M3: this includes a broken symlink (backAside now lstats).
  await backAsideCorruptPackageJson(sessionDir);
  await ensureMinimalPackageJson(sessionDir, sessionId);
  // R2-P3-S13-M3: never report 'minimal' without a parseable anchor
  // actually on disk — the old unconditional return sent npm at a
  // dangling link with an error that never named the problem.
  // Callers turn 'refused' into a named error.
  if ((await readJsonObject(path.join(sessionDir, 'package.json'))) === null) return 'refused';
  return 'minimal';
}

/** Names declared in a session `package.json` (dependencies + dev + peer by default). */
export async function readDeclaredPackageNames(
  sessionDir: string,
  sections: string[] = ['dependencies', 'devDependencies', 'peerDependencies'],
): Promise<Set<string>> {
  const declared = new Set<string>();
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(path.join(sessionDir, 'package.json'), 'utf-8'));
    if (parsed && typeof parsed === 'object') {
      for (const section of sections) {
        const rec = (parsed as Record<string, unknown>)[section];
        if (rec && typeof rec === 'object') {
          for (const name of Object.keys(rec)) declared.add(name);
        }
      }
    }
  } catch {
    /* no / unparseable package.json — nothing declared */
  }
  return declared;
}

export interface InstalledCheck {
  name: string;
  /** `node_modules/<name>/package.json` exists in the session dir. */
  present: boolean;
  /** The session `package.json` declares the name. */
  declared: boolean;
}

/**
 * Post-install verification: every name must be present under the
 * session `node_modules` AND declared in the session `package.json`.
 * An install that "succeeded" on exit code alone while landing in the
 * repo root fails both halves of this check.
 */
export async function verifyInstalledPackages(
  sessionDir: string,
  names: string[],
): Promise<InstalledCheck[]> {
  const declared = await readDeclaredPackageNames(sessionDir);
  const out: InstalledCheck[] = [];
  for (const name of names) {
    const present = await pathExists(path.join(sessionDir, 'node_modules', ...name.split('/'), 'package.json'));
    out.push({ name, present, declared: declared.has(name) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Serial-path plan stash: when omo_coordinate falls back to the serial
// path, the plan text is noted here and the scaffold check runs at turn
// end, after the main agent's own writes have landed. Module-level map
// (same pattern as parallelBuildRanSessions — the exec context is rebuilt
// on key rotation, so it cannot carry the stash across the turn).
// ---------------------------------------------------------------------------
const serialScaffoldPlans = new Map<string, string>();
const MAX_SERIAL_PLANS = 50;
/** R2-P2-S13-L12: stored plan text is bounded (head+tail kept so a
 * React mention at either end survives). */
const MAX_SERIAL_PLAN_CHARS = 32_768;

export function noteSerialScaffoldPlan(sessionId: string, planText: string): void {
  if (!sessionId || !planText.trim()) return;
  const bounded = planText.length > MAX_SERIAL_PLAN_CHARS
    ? `${planText.slice(0, MAX_SERIAL_PLAN_CHARS / 2)}\n…[plan truncated]…\n${planText.slice(-MAX_SERIAL_PLAN_CHARS / 2)}`
    : planText;
  // L12: delete before set so re-noting refreshes eviction order
  // (true LRU) — an active session's plan is never evicted first.
  serialScaffoldPlans.delete(sessionId);
  serialScaffoldPlans.set(sessionId, bounded);
  while (serialScaffoldPlans.size > MAX_SERIAL_PLANS) {
    const oldest = serialScaffoldPlans.keys().next().value;
    if (oldest === undefined) break;
    serialScaffoldPlans.delete(oldest);
  }
}

/** Read the stashed serial plan for a session without clearing it. */
export function peekSerialScaffoldPlan(sessionId: string | undefined): string | null {
  if (!sessionId) return null;
  return serialScaffoldPlans.get(sessionId) ?? null;
}

/** Take (and clear) the stashed serial plan for a session, if any. */
export function takeSerialScaffoldPlan(sessionId: string | undefined): string | null {
  if (!sessionId) return null;
  const plan = serialScaffoldPlans.get(sessionId) ?? null;
  serialScaffoldPlans.delete(sessionId);
  return plan;
}

/** Clear the stash for a session (turn start — a fresh turn re-notes its own plan). */
export function clearSerialScaffoldPlan(sessionId?: string): void {
  if (sessionId) serialScaffoldPlans.delete(sessionId);
}
