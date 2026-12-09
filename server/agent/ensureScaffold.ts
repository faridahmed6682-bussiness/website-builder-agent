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
 *   that already owns a `package.json` keeps its own scaffold story.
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
import { isRealNpmProject } from './npmProjectSignal.ts';

export interface EnsureScaffoldResult {
  /** True when the session is a React/TypeScript project (gate fired). */
  isReact: boolean;
  /** Template files created by this call (relative paths, never overwrites). */
  created: string[];
  /** Template files already present on disk (skipped, not overwritten). */
  skippedExisting: string[];
}

export interface EnsureScaffoldOptions {
  sessionDir: string;
  sessionId: string;
  /** Planner PARTS/architecture text; the React signal may also come from `.tsx` files on disk. */
  planText?: string;
  /** Template dir override (tests). Defaults to `server/agent/scaffold/react-vite/`. */
  templateDir?: string;
}

/** The scaffold bundle, in creation order (`package.json` first — it is the gate).
 * Template tsconfig note: `noUnusedLocals` / `noUnusedParameters` are
 * deliberately false (unlike the stock Vite template) — coder-written
 * code often leaves an unused import behind, and the scaffold must not
 * be the thing that fails the build; compile_applet is the type gate. */
const TEMPLATE_FILES = ['package.json', 'vite.config.ts', 'tsconfig.json', 'src/main.tsx', 'src/index.css'] as const;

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

/** Bounded recursive walk (skips node_modules/.git/dist) for any `.tsx` file. */
async function hasTsxFile(dir: string, budget = 200): Promise<boolean> {
  let seen = 0;
  const walk = async (d: string): Promise<boolean> => {
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      if (seen >= budget) return false;
      seen++;
      const abs = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist') continue;
        if (await walk(abs)) return true;
      } else if (e.isFile() && e.name.endsWith('.tsx')) {
        return true;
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

/**
 * Template-or-nothing scaffold step (orchestrator path). No-op for a
 * non-React plan and for a session that already has a `package.json`;
 * never overwrites an existing file. Gap A: also a no-op for a
 * Sandpack-only React session — the React half (isReactSession) holds
 * but the npm half (isRealNpmProject) does not, so no template bundle
 * is injected into a session that compiles in-browser. `isReact` stays
 * true for such a session (it IS React); only `created` is empty, and
 * all three orchestrator call sites consume `created` only.
 */
export async function ensureScaffold(opts: EnsureScaffoldOptions): Promise<EnsureScaffoldResult> {
  const { sessionDir, sessionId, planText } = opts;
  const templateDir = opts.templateDir ?? TEMPLATE_DIR;
  const isReact = await isReactSession(sessionDir, planText);
  if (!isReact) return { isReact: false, created: [], skippedExisting: [] };
  // The gate is `package.json` absence: a session that already owns one
  // has its own scaffold story — do not second-guess it by adding files.
  if (await pathExists(path.join(sessionDir, 'package.json'))) {
    const skippedExisting: string[] = [];
    for (const rel of TEMPLATE_FILES) {
      if (await pathExists(path.join(sessionDir, rel))) skippedExisting.push(rel);
    }
    return { isReact: true, created: [], skippedExisting };
  }
  // Gap A (Sandpack discriminator): a React session with no npm signal
  // (react/react-dom imports only, no vite.config.*, no package.json)
  // is a Sandpack session — do not inject the npm template bundle.
  if (!(await isRealNpmProject(sessionDir))) {
    return { isReact: true, created: [], skippedExisting: [] };
  }
  const created: string[] = [];
  const skippedExisting: string[] = [];
  for (const rel of TEMPLATE_FILES) {
    const target = path.join(sessionDir, rel);
    if (await pathExists(target)) {
      skippedExisting.push(rel);
      continue;
    }
    let content = await fs.readFile(path.join(templateDir, rel), 'utf-8');
    if (rel === 'package.json') content = content.replaceAll('__SESSION_ID__', sessionId);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf-8');
    created.push(rel);
  }
  return { isReact: true, created, skippedExisting };
}

/** Minimal `package.json` — the install-path fallback only, never the orchestrator path. */
export function minimalPackageJson(sessionId: string): string {
  return `${JSON.stringify({ name: sessionId, private: true, version: '0.0.0', dependencies: {} }, null, 2)}\n`;
}

/** Write a minimal `package.json` if none exists. Returns true when it wrote one. */
export async function ensureMinimalPackageJson(sessionDir: string, sessionId: string): Promise<boolean> {
  const target = path.join(sessionDir, 'package.json');
  if (await pathExists(target)) return false;
  await fs.mkdir(sessionDir, { recursive: true });
  await fs.writeFile(target, minimalPackageJson(sessionId), 'utf-8');
  return true;
}

export type InstallScaffoldResult = 'template' | 'minimal' | 'exists';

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
 */
export async function ensureScaffoldForInstall(
  sessionDir: string,
  sessionId: string,
): Promise<InstallScaffoldResult> {
  if (await pathExists(path.join(sessionDir, 'package.json'))) return 'exists';
  try {
    const res = await ensureScaffold({ sessionDir, sessionId });
    if (res.created.includes('package.json')) return 'template';
  } catch {
    /* template unreadable — fall through to the minimal fallback */
  }
  await ensureMinimalPackageJson(sessionDir, sessionId);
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

export function noteSerialScaffoldPlan(sessionId: string, planText: string): void {
  if (!sessionId || !planText.trim()) return;
  serialScaffoldPlans.set(sessionId, planText);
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
