// Plan-as-a-file architect/editor split (coding-power slice 8c,
// report Part 2 #4).
//
// The planner turn (runOmoCoordinate, geminiService.ts) already makes ONE
// prose-only, tool-free call on the cheap chain. The new bits are:
//   (a) the plan is persisted as PLAN.md + tasks.md in the project
//       session dir (projects/<session>/ — the placement rule; S18
//       session ownership: the files land in the session's own dir, never
//       the repo root, and only when a session id exists);
//   (b) each parallel coder receives only its slice + the files it
//       touches (planSliceForPart), not the full plan or history — the
//       shared architecture section rides along as the design contract,
//       other parts' entries do not;
//   (c) a cheap plan sanity check (each task names real, safe files)
//       runs at persist time and warns instead of blocking — a bad plan
//       propagates, so the existing reviewer + verify gates stay the
//       enforcement; this check only surfaces the problem early.
// Trivial / one-file builds skip the fan-out as before: tryRunParallelBuild
// returns null for <2 parts and the turn stays serial (zero extra model
// calls). Persisting the two small files is file I/O, not a model turn,
// so it is not skipped — it is the audit trail the serial path re-reads.
// Pure + filesystem only: no imports from geminiService/parallelBuild
// (both would be import cycles — parallelBuild imports geminiService,
// geminiService imports this module).

import fs from 'fs/promises';
import path from 'path';

/**
 * Files a plan may never name (R1 L13: the ONE shared set — parallelBuild.ts
 * imports this instead of keeping its own copy, so the two normalisers
 * can never diverge again: a plan naming projects/package.json is
 * flagged here exactly as the parallel build refuses it there).
 */
export const PROTECTED_FILES = new Set(['server.ts', 'vite.config.ts', 'tsconfig.json', 'package.json', 'package-lock.json']);

/** Config/manifest filenames allowed ONLY inside an explicit user session project (`projects/<sessionId>/...`). */
export const SESSION_WRITABLE_CONFIG_FILES = new Set(['package.json', 'tsconfig.json', 'vite.config.ts']);

/**
 * True when `relPath` targets a protected file in a forbidden scope.
 * Repo-root / bare / `projects/<file>` / `src/...` paths stay strictly
 * refused for every PROTECTED_FILES basename, as do `server.ts` and
 * `package-lock.json` everywhere. Inside an explicit session folder
 * (`projects/<sessionId>/...`), `package.json`, `tsconfig.json`, and
 * `vite.config.ts` are permitted so React/TS/Vite projects build cleanly.
 */
export function isProtectedWorkspaceFile(relPath: string): boolean {
  const norm = (relPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const base = path.posix.basename(norm).toLowerCase();
  if (!PROTECTED_FILES.has(base)) return false;
  if (SESSION_WRITABLE_CONFIG_FILES.has(base) && /^projects\/[A-Za-z0-9_-]+\/.+/i.test(norm)) {
    return false;
  }
  return true;
}

/**
 * Site-asset extensions a bare plan file may carry (R1 L13: shared with
 * parallelBuild.ts, same single-source rule as PROTECTED_FILES).
 */
export const SITE_ASSET_EXTENSIONS = new Set([
  'html', 'css', 'js', 'ts', 'tsx', 'jsx', 'json', 'svg', 'xml', 'webmanifest', 'md',
]);

/** Normalise a planner-mentioned path to a safe workspace-relative file,
 * or null (same rule as parallelBuild.normalizePlanFile — bare protected
 * names stay refused without a session, while explicit
 * `projects/<sessionId>/package.json|tsconfig.json|vite.config.ts` pass
 * and bare scaffold names map to that session-target form when a
 * session id is given). */
export function normalizePlanFile(raw: string, sessionId?: string | null): string | null {
  // R2-P2-S17-M2: ONE normaliser for planFile + parallelBuild (which
  // imports this instead of keeping its own copy) — backslashes, a
  // leading ./ and trailing sentence punctuation are handled here so
  // both sides spell the same path. `src/main.tsx.` (PARTS line ending
  // a sentence) used to keep its dot and never tick off.
  let f = (raw || '').trim().replace(/^['"`]+|['"`]+$/g, '');
  // R2-P3-S17-M1: planners wrap filenames in markdown/bracket/brace
  // decoration (`**src/App.tsx**`, `[src/App.tsx]`, `{src/main.tsx}`)
  // and end list entries with a colon (`src/App.tsx:`). The wrapped
  // spellings never matched doneSet/disk in syncPlanTasksProgress, so
  // finished tasks stayed unchecked forever. Strip the wrappers here —
  // the ONE shared normaliser, so parallelBuild inherits it. Repeated
  // passes cover combined wrappers (`**[src/App.tsx]:**`).
  for (let i = 0; i < 4; i++) {
    const before = f;
    f = f.replace(/^[*[\]{(]+/, '').replace(/[*[\]})]+$/, '').replace(/:+$/, '').trim();
    f = f.replace(/^['"`]+|['"`]+$/g, '').trim();
    if (f === before) break;
  }
  f = f.replace(/^\.\/+/, '').replace(/^[/\\]+/, '').replace(/\\/g, '/').trim();
  f = f.replace(/[.,;):]+$/, '');
  if (!f || f.split('/').includes('..')) return null;
  // R2-P2-S02-L7: a trailing slash names a DIRECTORY, not a file —
  // `projects/` / `src/` must never become a part "file".
  if (f.endsWith('/')) return null;
  // R2-P1-S17-M1: models write the prefix in any case (Src/App.tsx,
  // Projects/<session>/package.json) — lowercase the projects//src/
  // prefix exactly as parallelBuild.normalizePlanFile does, so the plan
  // entry, the coder's file, and the tasks.md checklist all spell the
  // same path on case-sensitive Linux. Before this, Src/App.tsx stayed
  // verbatim in tasks.md while the coder wrote src/App.tsx, so the task
  // never ticked off and the turn wrongly reported it as remaining work.
  const prefix = /^(projects|src)\//i.exec(f);
  if (prefix) f = `${prefix[1].toLowerCase()}${f.slice(prefix[1].length)}`;
  const base = (f.split('/').pop() || '').toLowerCase();
  // Session-aware (BVF §1 step 1): a bare scaffold name (package.json /
  // tsconfig.json / vite.config.ts) is a session-targeted file when a
  // session id is available — the planner prompt spells them bare, so
  // refusing them here dropped all three before any coder saw them.
  // Without a session the repo-root protection is unchanged (refused).
  const safe = (sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  if (safe && !f.includes('/') && SESSION_WRITABLE_CONFIG_FILES.has(base)) {
    return `projects/${safe}/${base}`;
  }
  // R2-P2-S17-M2: a bare scaffold name in model case (Index.html)
  // canonicalises to lowercase — the coder writes index.html, so a
  // verbatim Index.html entry in tasks.md would never tick off on
  // case-sensitive Linux.
  if (!f.includes('/') && base === 'index.html') return 'index.html';
  if (isProtectedWorkspaceFile(f)) return null;
  if (f.startsWith('projects/') || f.startsWith('src/')) return f;
  // PAR-M1 (same rule as parallelBuild.normalizePlanFile — the duplicate
  // copy this function is): any other relative path with a directory
  // component is a real file (components/Navbar.tsx, lib/utils.ts, ...) —
  // the old code dropped it, so a plan naming nested files lost them
  // before any coder or the tasks.md list ever saw them.
  // sessionFileTarget places it under projects/<session>/; the executor
  // ownership guard still enforces foreign paths. Bare names keep the
  // site-asset allowlist below, so a stray word never becomes a file.
  if (f.includes('/')) return f;
  if (!f.includes('/')) {
    const ext = base.includes('.') ? (base.split('.').pop() || '') : '';
    if (ext && SITE_ASSET_EXTENSIONS.has(ext)) return f;
  }
  return null;
}

/** Dedupe key for two spellings of one session file (M34):
 * `src/App.tsx` vs `projects/<session>/src/App.tsx`, bare
 * `products.html` vs `projects/products.html` map to the same disk
 * target — dedupe on the target, never on the plan string. Shared by
 * extractPlanFiles/parsePlanFileList and parallelBuild. */
export function planFileDedupeKey(f: string, sessionId?: string | null): string {
  const safe = (sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  if (safe && f.startsWith(`projects/${safe}/`)) return f.slice(`projects/${safe}/`.length);
  const bare = /^projects\/([^/]+)$/.exec(f);
  if (bare) return bare[1];
  return f;
}

/** Split one PARTS line's file list (H14): split on commas AND
 * semicolons AND the word `and`; strip trailing sentence punctuation
 * (`.`, `;`, `)`) and parentheticals (`index.html (home)`) per token;
 * reject tokens that still contain whitespace; dedupe within the part
 * on the session target (M34). R2-P2-S17-M2: the ONE implementation —
 * parallelBuild imports this instead of keeping its own copy, so
 * tasks.md and the parallel coders can never disagree on a part's
 * files (the old planFile copy split on commas only, so
 * `src/main.tsx.` and `a.tsx and b.tsx` entries never ticked off). */
export function parsePlanFileList(raw: string, sessionId?: string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const list = (raw || '').replace(/^\s*files?\s*:\s*/i, '');
  // Split on commas/semicolons and on the word `and` ONLY when it is
  // whitespace-delimited (`\band\b` would split `salt-and-pepper.js`).
  for (let tok of ` ${list} `.split(/[,;]|\s+and\s+/i)) {
    tok = tok.trim().replace(/\s*\([^)]*\)\s*$/, '').trim();
    tok = tok.replace(/[.,;)]+$/, '').replace(/^\(+/, '').trim();
    tok = tok.replace(/^['"`]+|['"`]+$/g, '').trim();
    if (!tok || /\s/.test(tok)) continue;
    const f = normalizePlanFile(tok, sessionId);
    if (!f) continue;
    const key = planFileDedupeKey(f, sessionId);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

/** Every file path the plan names (normalised, deduped on the session
 * target, in plan order). R2-P2-S17-M2: this is the ONE plan miner —
 * parallelBuild.minePlanFiles delegates here. The old planFile regexes
 * used a restricted lowercase extension list (no jsx/svg/md/…) and
 * matched bare names only for scaffold + index.html, so a plan naming
 * `src/App.jsx`, `src/logo.svg`, `README.md` or bare `products.html`
 * built those files (the parallel path saw them) but tasks.md, the
 * remaining-tasks note and the sanity check never listed them. Full
 * SITE_ASSET_EXTENSIONS set, bare site-asset names, nested relative
 * paths (components/Navbar.tsx), and case-variant prefixes/scaffold
 * names (Src/App.tsx, Package.json) all match now. */
export function extractPlanFiles(planText: string, sessionId?: string | null): string[] {
  const text = planText || '';
  const found: [number, string][] = [];
  const seen = new Set<string>();
  const collect = (idx: number, raw: string): void => {
    const f = normalizePlanFile(raw, sessionId);
    if (!f) return;
    const key = planFileDedupeKey(f, sessionId);
    if (seen.has(key)) return;
    seen.add(key);
    found.push([idx, f]);
  };
  const exts = [...SITE_ASSET_EXTENSIONS].join('|');
  // Prefixed / nested / bare in ONE pass so plan order is natural.
  // The preceding-char guard keeps a match from being the TAIL of a
  // longer path (Card.tsx inside src/components/Card.tsx) or of a
  // dotted name (config.ts inside vite.config.ts).
  const re = new RegExp(
    `\\b((?:projects\\/|src\\/)[A-Za-z0-9_.\\-/]+\\.(?:${exts})` +
    `|[A-Za-z0-9_.-]+(?:\\/[A-Za-z0-9_.-]+)+\\.(?:${exts})` +
    `|[A-Za-z0-9_.-]+\\.(?:${exts}))\\b`,
    'gi',
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const prev = m.index > 0 ? text[m.index - 1] : '';
    if (prev === '/' || prev === '.' || /[A-Za-z0-9_-]/.test(prev)) continue;
    collect(m.index, m[1]);
  }
  return found.sort((a, b) => a[0] - b[0]).map(([, f]) => f);
}

export interface PlanSanity {
  ok: boolean;
  issues: string[];
}

/**
 * Cheap plan sanity check: the plan has an architecture + file-operations
 * section, names at least one file, and every path-like token it names
 * is a safe workspace-relative path (no traversal, no absolute paths, no
 * protected repo files). Warn-only: a failing check never blocks the
 * build — the reviewer + verify gates stay the enforcement.
 */
export function sanityCheckPlan(planText: string, sessionId?: string | null): PlanSanity {
  const issues: string[] = [];
  const text = planText || '';
  if (!/ARCHITECTURE:/i.test(text)) issues.push('plan has no ARCHITECTURE section');
  if (!/FILE OPERATIONS:/i.test(text)) issues.push('plan has no FILE OPERATIONS section');
  const files = extractPlanFiles(text, sessionId);
  if (files.length === 0) issues.push('plan names no files to create or edit');
  // Path-like tokens that FAILED normalisation (absolute paths, traversal,
  // protected files, or directory paths outside projects/ + src/) — likely
  // hallucinations the coder would otherwise chase. A bare filename with
  // no directory (e.g. "app.js" in prose) is ambiguous, not unsafe, and
  // is deliberately NOT flagged.
  // Slice 17 L2: the old delimiter class [`'"\s(] missed a path token
  // at position 0 (no preceding character) and one preceded by `:`,
  // `=`, `[`, `{`, or `,` — e.g. a plan starting with `/etc/passwd`,
  // or `files: [src/../../x.ts]`. The prefix is now `(?:^|[...])` so
  // start-of-text counts as a delimiter too. Warn-only as before.
  // R2-P1-S17-L3: the explicit class still missed every punctuation
  // mark it did not list (`;`, `|`, `)`, `>`, `*` — e.g.
  // `files;src/../../x.ts`, `a|/etc/passwd`, `see)/etc/passwd` were
  // never matched, so no warning was emitted). The delimiter is now
  // inverted: a token may follow start-of-text or ANY character that
  // is not itself a token character. Same class on both regexes.
  const tokenRe = new RegExp(`(?:^|[^A-Za-z0-9_.\\-/])([A-Za-z0-9_.\\-/]+\\.(?:${[...SITE_ASSET_EXTENSIONS].join('|')}))\\b`, 'gi');
  const bad: string[] = [];
  let tm: RegExpExecArray | null;
  while ((tm = tokenRe.exec(text))) {
    const raw = tm[1];
    // A bare scaffold name is safe (session-targeted) when a session id
    // is available — only flag it as protected when there is no session.
    if (raw.startsWith('/') || raw.includes('..') || (isProtectedWorkspaceFile(raw) && !normalizePlanFile(raw, sessionId))) {
      if (!bad.includes(raw)) bad.push(raw);
    } else if (raw.includes('/') && !normalizePlanFile(raw, sessionId)) {
      if (!bad.includes(raw)) bad.push(raw);
    }
  }
  // Absolute / traversal paths WITHOUT a file extension (e.g. /etc/passwd)
  // never match the extension regex above — scan for them separately.
  const unsafeRe = /(?:^|[^A-Za-z0-9_.\-/])((?:\/[A-Za-z0-9_.-]+)+|\.\.[A-Za-z0-9_./-]*)/g;
  let um: RegExpExecArray | null;
  while ((um = unsafeRe.exec(text))) {
    if (!bad.includes(um[1])) bad.push(um[1]);
  }
  for (const b of bad.slice(0, 5)) issues.push(`plan names an unsafe or out-of-scope file: ${b}`);
  return { ok: issues.length === 0, issues };
}

/** One PARTS: entry as parsed from the plan text (same shape as the
 * planner prompt asks for: `N. <title> — files: <a>, <b>`). */
export interface PlanPartEntry {
  title: string;
  files: string[];
}

/** Parse the plan's PARTS: section into entries (empty when the plan has
 * none / "PARTS: none"). */
export function parsePlanParts(planText: string, sessionId?: string | null): PlanPartEntry[] {
  const text = planText || '';
  const partsIdx = text.search(/^PARTS:\s*$/im);
  if (partsIdx < 0) return [];
  const entries: PlanPartEntry[] = [];
  for (const line of text.slice(partsIdx).split('\n').slice(1)) {
    if (/^[A-Z][A-Z _-]{2,}:\s*$/.test(line)) break;
    if (/^\s*none\s*$/i.test(line)) return [];
    const m = line.match(/^\s*\d+[.)]\s*(.+?)\s*[—–-]\s*files:\s*(.+)$/i);
    if (!m) continue;
    const files = parsePlanFileList(m[2], sessionId);
    if (files.length) entries.push({ title: m[1].trim().slice(0, 80), files });
  }
  return entries;
}

export interface PlanFiles {
  planMd: string;
  tasksMd: string;
  files: string[];
  sanity: PlanSanity;
}

/**
 * Render PLAN.md + tasks.md from one planner turn. PLAN.md keeps the raw
 * plan text VERBATIM (the source of truth — never reworded by this
 * function); tasks.md is the spec-kit-style checklist the reviewer /
 * tester check off against the plan instead of re-reading code.
 */
export function buildPlanFiles(task: string, planText: string, sessionId?: string | null): PlanFiles {
  const sanity = sanityCheckPlan(planText, sessionId);
  const files = extractPlanFiles(planText, sessionId);
  const parts = parsePlanParts(planText, sessionId);
  const planMd = [
    '# Plan',
    '',
    `Task: ${task}`,
    '',
    ...(sanity.ok ? [] : ['> Plan sanity check flagged issues (warn-only — the reviewer + verify gates still enforce):', ...sanity.issues.map((i) => `> - ${i}`), '']),
    '## Planner output (verbatim)',
    '',
    (planText || '').trim() || '(empty plan)',
    '',
  ].join('\n');
  const lines: string[] = ['# Tasks', '', `Task: ${task}`, ''];
  if (parts.length) {
    for (const p of parts) {
      lines.push(`## ${p.title}`);
      for (const f of p.files) lines.push(`- [ ] ${f}`);
      lines.push('');
    }
    // R2-P3-S17-L6: compare on the session-target dedupe key
    // (lowercased), not exact strings — `src/App.tsx` in PARTS vs
    // `projects/<session>/src/App.tsx` (or a case variant) mined from
    // FILE OPERATIONS is the SAME file and must not reappear under
    // "Unassigned files".
    const inParts = new Set(
      parts.flatMap((p) => p.files).map((f) => planFileDedupeKey(f, sessionId).toLowerCase()),
    );
    const unassigned = files.filter((f) => !inParts.has(planFileDedupeKey(f, sessionId).toLowerCase()));
    if (unassigned.length) {
      lines.push('## Unassigned files');
      for (const f of unassigned) lines.push(`- [ ] ${f}`);
      lines.push('');
    }
  } else {
    for (const f of files) lines.push(`- [ ] ${f}`);
    if (!files.length) lines.push('- [ ] (no files named in the plan)');
    lines.push('');
  }
  return { planMd, tasksMd: lines.join('\n'), files, sanity };
}

export interface PlanSlice {
  /** Shared design contract (ARCHITECTURE section, capped). Byte-identical
   * across parts of one plan (R1 M7): the per-part title lives ONLY in
   * coderUserPrompt's volatile tail, never in this shared slice, so the
   * provider's implicit cache can reuse the prefix. The file list itself
   * is added by coderUserPrompt's YOUR PART section, so it is not
   * repeated here. */
  architecture: string;
}

/**
 * The slice one parallel coder receives: the shared architecture section
 * (design contract, capped at 1500 chars). Never the full plan, never
 * another part's files, never history, and — R1 M7 — never the part's
 * own title: the slice is byte-identical across parts (the title is
 * appended once by coderUserPrompt's YOUR PART section). Falls back to
 * the whole plan (capped) when the plan has no parseable PARTS section
 * — the caller (tryRunParallelBuild) only fans out when parts parsed, so
 * the fallback is a safety net, not the normal path.
 *
 * R1 M7: the `part` parameter is gone — the old signature took the part
 * so it could append `YOUR PART: <title>` to the architecture, which
 * broke the byte-identity claim and duplicated the title (coderUserPrompt
 * prints it again). The slice takes the plan text only.
 */
export function planSliceForPart(planText: string): PlanSlice {
  const text = planText || '';
  const fileOpsIdx = text.search(/^FILE OPERATIONS:/im);
  const archRaw = (fileOpsIdx >= 0 ? text.slice(0, fileOpsIdx) : text)
    .replace(/^ARCHITECTURE:\s*/i, '')
    .trim();
  const architecture = archRaw.slice(0, 1500) || '(no architecture spec — use sensible defaults matching the task)';
  return { architecture };
}

export interface PersistedPlanText {
  planMd: string;
  tasksMd: string;
}

/**
 * Read the persisted PLAN.md + tasks.md back from the session dir
 * (R2 N5: R1 M2 persisted them, but nothing read them — the reviewer
 * re-read code instead of the plan, and the tasks.md checklist was
 * never checked off against anything). Returns null when there is no
 * session or neither file exists; a missing half reads as '' — a plan
 * written by an older turn may have only PLAN.md. Never throws: a
 * missing/unreadable plan must never fail the reviewer brief.
 */
export async function readPersistedPlan(
  sessionId: string | undefined | null,
): Promise<PersistedPlanText | null> {
  const safe = (sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!safe) return null;
  try {
    const dir = path.resolve(process.cwd(), 'projects', safe);
    const [planMd, tasksMd] = await Promise.all([
      fs.readFile(path.join(dir, 'PLAN.md'), 'utf-8').catch(() => ''),
      fs.readFile(path.join(dir, 'tasks.md'), 'utf-8').catch(() => ''),
    ]);
    if (!planMd && !tasksMd) return null;
    return { planMd, tasksMd };
  } catch {
    return null;
  }
}

export interface PersistedPlan {
  planPath: string;
  tasksPath: string;
  files: string[];
  sanity: PlanSanity;
}

/**
 * Atomic write (slice 17 L1): write to a unique tmp file beside the
 * target and rename, so a crash mid-write can never leave a torn
 * PLAN.md / tasks.md behind — the pattern every other persistence
 * path in this slice already uses (jobs.ts, usage.ts, lessons.ts).
 * A crash between the two writes in persistPlanFiles can still pair a
 * new PLAN.md with stale tasks.md, but neither file itself is torn.
 */
async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const tmp = `${filePath}.tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
  await fs.writeFile(tmp, content, 'utf-8');
  await fs.rename(tmp, filePath);
}

/**
 * Persist PLAN.md + tasks.md into the session dir (projects/<session>/).
 * Returns null when there is no session (no dir to own the files) or no
 * plan text, or when the write fails (logged, never throws — a plan-file
 * failure must never fail the turn). The session dir is created on
 * demand; a dir with only PLAN.md is not a listed project (listProjects
 * requires index.html), so a turn that dies before writing code leaves
 * no stray project entry.
 */
export async function persistPlanFiles(
  sessionId: string | undefined | null,
  task: string,
  planText: string,
): Promise<PersistedPlan | null> {
  const safe = (sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!safe || !(planText || '').trim()) return null;
  try {
    const dir = path.resolve(process.cwd(), 'projects', safe);
    await fs.mkdir(dir, { recursive: true });
    const built = buildPlanFiles(task, planText, safe);
    const planPath = path.join(dir, 'PLAN.md');
    const tasksPath = path.join(dir, 'tasks.md');
    await writeFileAtomic(planPath, built.planMd);
    await writeFileAtomic(tasksPath, built.tasksMd);
    return { planPath, tasksPath, files: built.files, sanity: built.sanity };
  } catch (e: unknown) {
    console.warn(`[plan-file] could not persist PLAN.md/tasks.md for session ${safe}:`, e);
    return null;
  }
}

function normalizeTaskEntry(raw: string, safeSession: string): string {
  // R2-P3-S17-M1: a tasks.md written before the wrapper fix can carry
  // `**src/App.tsx**` / `[src/App.tsx]` / `src/App.tsx:` entries —
  // strip the same wrappers normalizePlanFile does so they can tick off.
  let cleaned = raw.trim()
    .replace(/^[*[\]{(]+/, '').replace(/[*[\]})]+$/, '').replace(/:+$/, '').trim()
    .replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  // R2-P1-S17-L5: reject any `..` segment — path.resolve(dir, entry)
  // would otherwise escape the session dir in the fs.stat completion
  // check, so a tasks.md entry like `../../package.json` (planner
  // hallucination, or a hand-edited tasks.md) resolved to a repo-root
  // file that exists and ticked itself done. '' never matches doneSet
  // and is never statted (the caller guards on a truthy entry).
  if (cleaned.split('/').includes('..')) return '';
  // R2-P1-S17-M1 safety net: a tasks.md entry written in model case
  // (Src/App.tsx, Projects/<session>/...) must still tick off — the
  // completion check runs on case-sensitive Linux, so lowercase the
  // leading projects//src/ prefix (before and after stripping the
  // session prefix) before comparing / statting.
  const lowerPrefix = (s: string): string => {
    const p = /^(projects|src)\//i.exec(s);
    return p ? `${p[1].toLowerCase()}${s.slice(p[1].length)}` : s;
  };
  cleaned = lowerPrefix(cleaned);
  const sessionPrefix = `projects/${safeSession}/`;
  if (cleaned.startsWith(sessionPrefix)) return lowerPrefix(cleaned.slice(sessionPrefix.length));
  if (cleaned.startsWith('projects/')) return lowerPrefix(cleaned.slice('projects/'.length));
  return cleaned;
}

/**
 * Tick off completed `- [ ] <file>` items in `projects/<session>/tasks.md`
 * whenever those files were mutated or exist on disk, returning the remaining
 * unchecked planned tasks. Never throws.
 */
export async function syncPlanTasksProgress(
  sessionId: string | undefined | null,
  mutatedFiles: Iterable<string> = [],
): Promise<string[]> {
  const safe = (sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!safe) return [];
  const dir = path.resolve(process.cwd(), 'projects', safe);
  const tasksPath = path.join(dir, 'tasks.md');
  let content = '';
  try {
    content = await fs.readFile(tasksPath, 'utf-8');
  } catch {
    return [];
  }
  if (!content.trim()) return [];

  const doneSet = new Set<string>();
  for (const f of mutatedFiles) {
    if (typeof f !== 'string' || !f.trim()) continue;
    // R2-P1-S17-L5: a rejected (`..`) mutated path normalises to '' —
    // never add it: '' must never be a matchable done entry, or a `..`
    // tasks.md entry (also '') would tick itself done via doneSet.
    const norm = normalizeTaskEntry(f, safe);
    if (norm) doneSet.add(norm);
  }

  const lines = content.split('\n');
  let changed = false;
  const remaining: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*-\s*)\[\s\]\s+(.+?)\s*$/);
    if (!m) continue;
    const rawEntry = m[2];
    if (rawEntry === '(no files named in the plan)') continue;
    const normEntry = normalizeTaskEntry(rawEntry, safe);
    // R2-P1-S17-L5: a rejected (`..`) entry normalises to '' and must
    // never match — the falsy guard keeps it out of the doneSet lookup
    // (and the stat below), so it stays unchecked and remaining.
    let completed = normEntry ? doneSet.has(normEntry) : false;
    if (!completed && normEntry) {
      try {
        const st = await fs.stat(path.resolve(dir, normEntry));
        if (st.isFile()) completed = true;
      } catch {
        // Not written on disk yet
      }
    }
    if (completed) {
      lines[i] = `${m[1]}[x] ${rawEntry}`;
      changed = true;
    } else {
      remaining.push(rawEntry);
    }
  }

  if (changed) {
    try {
      await writeFileAtomic(tasksPath, lines.join('\n'));
    } catch {
      // Non-fatal
    }
  }

  return remaining;
}

/**
 * Read currently unchecked `- [ ] ...` entries from `projects/<session>/tasks.md`.
 * Never throws.
 */
export async function getRemainingPlanTasks(
  sessionId: string | undefined | null,
): Promise<string[]> {
  const safe = (sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!safe) return [];
  try {
    const tasksPath = path.resolve(process.cwd(), 'projects', safe, 'tasks.md');
    const content = await fs.readFile(tasksPath, 'utf-8');
    const remaining: string[] = [];
    for (const line of content.split('\n')) {
      const m = line.match(/^\s*-\s*\[\s\]\s+(.+?)\s*$/);
      if (!m) continue;
      const entry = m[1].trim();
      if (entry && entry !== '(no files named in the plan)') {
        remaining.push(entry);
      }
    }
    return remaining;
  } catch {
    return [];
  }
}
