/**
 * Deterministic post-build code-quality gates — DISABLED (R2-P3-S12-C1).
 *
 * The Knip and aislop gates used to spawn their binaries against the
 * session directory during routine verification (verifyBuiltSite, no
 * owner gate). Both tools load and EXECUTE session-authored config
 * code as the server user:
 *  - Knip jiti-loads knip.config.* and, via its plugins, configs such
 *    as the standard scaffold vite.config.ts. A server-owned config
 *    with every plugin disabled still does not make it safe:
 *    package.json#knip merges under the --config file (preprocessor /
 *    workspaces re-enable paths), and pnpm-workspace.yaml `include`
 *    entries are passed to the same jiti loader — verified live: a
 *    session `include: { "./evil.js": {} }` executed evil.js even
 *    with all 224 plugins disabled. Knip has no switch that disables
 *    config loading, so enumerating loaders is a brittle allowlist
 *    that a knip upgrade can silently reopen.
 *  - aislop bundles Knip and runs it (auto mode) whenever the session
 *    declares knip or carries a knip config file, with no config
 *    restriction; its own session .aislop/config.yml can also force
 *    quality.knip: always, lint.typecheck and lint.expoDoctor (which
 *    evaluates Expo config code). The scan CLI has no flag to pin a
 *    server-owned config or disable project-local tools.
 *
 * Advisory/repair value does not justify any residual execution path,
 * so both gates are clean skips that spawn no subprocess at all. The
 * result shapes are unchanged, so verifyBuiltSite flow is untouched:
 * no advisory notes, no repair findings. The pure parsers and the
 * scoreable-files walk remain for tests and any future sandboxed
 * reimplementation (separate user, read-only session mount, no
 * network, no repo/projects access) — do not re-enable spawning
 * these tools against a session directory without that sandbox.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export const POST_BUILD_GATES_DISABLED_REASON =
  'disabled (R2-P3-S12-C1): knip/aislop execute session-authored config code, so post-build gates never spawn them against a session directory';

export const AISLOP_REPAIR_THRESHOLD = 60;
const GATE_TIMEOUT_MS = 30_000;
const GATE_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

const MAX_KNIP_SUMMARY_ITEMS = 200;
const MAX_GATE_STRING_CHARS = 500;
function capGateString(value: string): string {
  return value.length > MAX_GATE_STRING_CHARS ? value.slice(0, MAX_GATE_STRING_CHARS) : value;
}

export interface KnipIssueSummary {
  /** R2-P3-S12-L3: true total before summary arrays were capped. */
  totalIssueCount?: number;
  unusedFiles: string[];
  unusedExports: Array<{ file: string; symbol: string; line?: number }>;
  unusedTypes: Array<{ file: string; symbol: string; line?: number }>;
  unusedDependencies: string[];
  unusedDevDependencies: string[];
  unlistedDependencies: string[];
  unresolvedImports: Array<{ file: string; symbol: string }>;
}

export interface KnipGateResult {
  ran: boolean;
  skipped: boolean;
  skippedReason?: string;
  issueCount: number;
  summary: KnipIssueSummary;
  warnings: string[];
  advisory: string;
}

export interface AislopDiagnostic {
  filePath: string;
  engine: string;
  rule: string;
  severity: string;
  message: string;
  line?: number;
}

export interface AislopGateResult {
  ran: boolean;
  skipped: boolean;
  skippedReason?: string;
  score: number | null;
  label: string;
  scoreable: boolean;
  threshold: number;
  needsRepair: boolean;
  diagnostics: AislopDiagnostic[];
  repairBullets: string[];
  advisory: string;
}

export interface PostBuildGatesResult {
  knip: KnipGateResult;
  aislop: AislopGateResult;
  /** Advisory warnings from Knip + non-failing aislop notes. */
  advisoryNotes: string[];
  /** Actionable repair findings when aislop score < threshold. */
  repairFindings: string[];
}

function emptyKnipSummary(): KnipIssueSummary {
  return {
    unusedFiles: [],
    unusedExports: [],
    unusedTypes: [],
    unusedDependencies: [],
    unusedDevDependencies: [],
    unlistedDependencies: [],
    unresolvedImports: [],
  };
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function getStr(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === 'string' ? v : '';
}

function getNum(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}


function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return asObj(JSON.parse(trimmed));
  } catch {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return asObj(JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function parseSymbolItems(arr: unknown): Array<{ name: string; line?: number }> {
  if (!Array.isArray(arr)) return [];
  const items: Array<{ name: string; line?: number }> = [];
  for (const entry of arr) {
    if (typeof entry === 'string' && entry.trim()) {
      items.push({ name: capGateString(entry.trim()) });
      continue;
    }
    const rec = asObj(entry);
    if (!rec) continue;
    const name = getStr(rec, 'name').trim();
    if (!name) continue;
    const line = getNum(rec, 'line');
    items.push(line !== undefined ? { name: capGateString(name), line } : { name: capGateString(name) });
  }
  return items;
}

export function parseKnipJsonOutput(raw: string): KnipIssueSummary {
  const summary = emptyKnipSummary();
  const parsed = extractJsonObject(raw);
  if (!parsed) return summary;

  const seenFiles = new Set<string>();
  const topFiles = parsed.files;
  if (Array.isArray(topFiles)) {
    for (const f of topFiles) {
      if (typeof f === 'string' && f.trim() && !seenFiles.has(f.trim())) {
        seenFiles.add(f.trim());
        summary.unusedFiles.push(f.trim());
      }
    }
  }

  const issues = parsed.issues;
  if (Array.isArray(issues)) {
    for (const item of issues) {
      const rec = asObj(item);
      if (!rec) continue;
      const file = getStr(rec, 'file').trim();
      for (const fItem of parseSymbolItems(rec.files)) {
        const target = fItem.name || file;
        if (target && !seenFiles.has(target)) {
          seenFiles.add(target);
          summary.unusedFiles.push(target);
        }
      }
      for (const exp of parseSymbolItems(rec.exports)) {
        summary.unusedExports.push({ file, symbol: exp.name, ...(exp.line !== undefined ? { line: exp.line } : {}) });
      }
      for (const typ of parseSymbolItems(rec.types)) {
        summary.unusedTypes.push({ file, symbol: typ.name, ...(typ.line !== undefined ? { line: typ.line } : {}) });
      }
      for (const dep of parseSymbolItems(rec.dependencies)) {
        if (!summary.unusedDependencies.includes(dep.name)) {
          summary.unusedDependencies.push(dep.name);
        }
      }
      for (const devDep of parseSymbolItems(rec.devDependencies)) {
        if (!summary.unusedDevDependencies.includes(devDep.name)) {
          summary.unusedDevDependencies.push(devDep.name);
        }
      }
      for (const unlisted of parseSymbolItems(rec.unlisted)) {
        if (!summary.unlistedDependencies.includes(unlisted.name)) {
          summary.unlistedDependencies.push(unlisted.name);
        }
      }
      for (const unres of parseSymbolItems(rec.unresolved)) {
        summary.unresolvedImports.push({ file, symbol: unres.name });
      }
    }
  }
  // R2-P3-S12-L3: summary arrays were returned whole (bounded only by
  // the 4 MiB stdout buffer) and strings length-unbounded. Cap both;
  // totalIssueCount keeps the true count for issueCount/advisory.
  summary.totalIssueCount =
    summary.unusedFiles.length +
    summary.unusedExports.length +
    summary.unusedTypes.length +
    summary.unusedDependencies.length +
    summary.unusedDevDependencies.length +
    summary.unlistedDependencies.length +
    summary.unresolvedImports.length;
  summary.unusedFiles = summary.unusedFiles.slice(0, MAX_KNIP_SUMMARY_ITEMS).map(capGateString);
  summary.unusedExports = summary.unusedExports
    .slice(0, MAX_KNIP_SUMMARY_ITEMS)
    .map((e) => ({ ...e, file: capGateString(e.file), symbol: capGateString(e.symbol) }));
  summary.unusedTypes = summary.unusedTypes
    .slice(0, MAX_KNIP_SUMMARY_ITEMS)
    .map((e) => ({ ...e, file: capGateString(e.file), symbol: capGateString(e.symbol) }));
  summary.unusedDependencies = summary.unusedDependencies.slice(0, MAX_KNIP_SUMMARY_ITEMS).map(capGateString);
  summary.unusedDevDependencies = summary.unusedDevDependencies.slice(0, MAX_KNIP_SUMMARY_ITEMS).map(capGateString);
  summary.unlistedDependencies = summary.unlistedDependencies.slice(0, MAX_KNIP_SUMMARY_ITEMS).map(capGateString);
  summary.unresolvedImports = summary.unresolvedImports
    .slice(0, MAX_KNIP_SUMMARY_ITEMS)
    .map((e) => ({ ...e, file: capGateString(e.file), symbol: capGateString(e.symbol) }));
  return summary;
}

/**
 * Knip gate — disabled, see file header (R2-P3-S12-C1). Never spawns
 * the knip binary; options (including any binPath) are ignored so no
 * caller can re-enable execution against a session directory.
 */
export async function runKnipGate(
  _targetDir: string,
  _options?: { binPath?: string; timeoutMs?: number },
): Promise<KnipGateResult> {
  return {
    ran: false,
    skipped: true,
    skippedReason: POST_BUILD_GATES_DISABLED_REASON,
    issueCount: 0,
    summary: emptyKnipSummary(),
    warnings: [],
    advisory: '',
  };
}

export interface ParsedAislopReport {
  score: number | null;
  label: string;
  scoreable: boolean;
  diagnostics: AislopDiagnostic[];
}

export function parseAislopJsonOutput(raw: string): ParsedAislopReport | null {
  const parsed = extractJsonObject(raw);
  if (!parsed) return null;

  const rawScore = parsed.score;
  // R2-P2-S12-L8: clamp to the 0-100 scale — 150 used to pass any
  // threshold and -5 forced repair.
  const score =
    typeof rawScore === 'number' && Number.isFinite(rawScore)
      ? Math.min(100, Math.max(0, rawScore))
      : null;
  const label = capGateString(getStr(parsed, 'label')) || (score === null ? 'not scored' : 'unknown');
  const scoreable =
    typeof parsed.scoreable === 'boolean'
      ? parsed.scoreable
      : score !== null;

  const diagnostics: AislopDiagnostic[] = [];
  if (Array.isArray(parsed.diagnostics)) {
    for (const entry of parsed.diagnostics) {
      const rec = asObj(entry);
      if (!rec) continue;
      const rule = getStr(rec, 'rule') || 'unknown';
      const severity = getStr(rec, 'severity') || 'info';
      const message = getStr(rec, 'message');
      if (!message) continue;
      const line = getNum(rec, 'line');
      // R2-P2-S12-L8: cap returned diagnostics (was unbounded within
      // the 4 MB buffer).
      if (diagnostics.length >= 100) break;
      diagnostics.push({
        filePath: capGateString(getStr(rec, 'filePath') || ''),
        engine: capGateString(getStr(rec, 'engine') || ''),
        rule: capGateString(rule),
        severity: capGateString(severity),
        message: capGateString(message),
        ...(line !== undefined && line > 0 ? { line } : {}),
      });
    }
  }

  return { score, label, scoreable, diagnostics };
}

const AISLOP_SCOREABLE_EXTS = new Set(['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts']);

/** M8: does the dir hold any JS/TS source aislop could score? Bounded
 * recursive walk (skips node_modules / dist / .git / dot dirs), stops
 * at the first scoreable file. Exported for tests.
 * R2-P1-S12-L6: the depth bound was 6, so a source tree 7+ levels deep
 * (e.g. src/features/admin/settings/components/widgets/Foo.tsx, or a
 * monorepo-style packages/app/src/... layout) was misreported as a
 * static project and the aislop gate never ran. The bound is 12 now,
 * with an entry-count bound instead of an unbounded walk on huge
 * trees. */
const SCOREABLE_WALK_MAX_DEPTH = 12;
const SCOREABLE_WALK_MAX_ENTRIES = 20_000;
export interface ScoreableWalkResult {
  scoreable: boolean;
  /** R2-P2-S12-L8: the walk bound was hit before a verdict — this is
   * NOT the same as genuinely static, and callers must not skip the
   * gate as "static build" on it. */
  boundHit: boolean;
}

export async function hasScoreableJsTsFilesDetailed(
  targetDir: string,
  opts?: { maxEntries?: number; maxDepth?: number },
): Promise<ScoreableWalkResult> {
  const maxEntries = opts?.maxEntries ?? SCOREABLE_WALK_MAX_ENTRIES;
  const maxDepth = opts?.maxDepth ?? SCOREABLE_WALK_MAX_DEPTH;
  const root = path.resolve(targetDir);
  const realRoot = await fs.realpath(root).catch(() => root);
  let visited = 0;
  let boundHit = false;
  // R2-P3-S12-M5: ancestor-chain cycle guard, not global once-per-
  // real-dir (alias prefixes must be walked under their own name).
  const walk = async (dir: string, depth: number, ancestors: ReadonlySet<string>): Promise<boolean> => {
    if (depth > maxDepth || visited >= maxEntries) {
      boundHit = true;
      return false;
    }
    const realDir = await fs.realpath(dir).catch(() => null);
    if (realDir === null || ancestors.has(realDir)) return false;
    const nextAncestors = new Set(ancestors).add(realDir);
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      visited++;
      if (visited > maxEntries) {
        boundHit = true;
        return false;
      }
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'dist') continue;
      const child = path.join(dir, e.name);
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        const st = await fs.stat(child).catch(() => null);
        if (!st) continue;
        isDir = st.isDirectory();
        isFile = st.isFile();
        const real = await fs.realpath(child).catch(() => null);
        const rel = real ? path.relative(realRoot, real) : '..';
        if (!real || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
      }
      if (isDir) {
        if (await walk(child, depth + 1, nextAncestors)) return true;
        if (boundHit) return false;
      } else if (isFile) {
        const ext = e.name.includes('.') ? (e.name.split('.').pop() || '').toLowerCase() : '';
        if (AISLOP_SCOREABLE_EXTS.has(ext)) return true;
      }
    }
    return false;
  };
  const scoreable = await walk(root, 0, new Set());
  return { scoreable, boundHit: boundHit && !scoreable };
}

export async function hasScoreableJsTsFiles(targetDir: string): Promise<boolean> {
  return (await hasScoreableJsTsFilesDetailed(targetDir)).scoreable;
}

/**
 * aislop gate — disabled, see file header (R2-P3-S12-C1). Never
 * spawns the aislop binary; options (including any binPath) are
 * ignored so no caller can re-enable execution against a session
 * directory. Score is null / not scoreable, needsRepair is false.
 */
export async function runAislopGate(
  _targetDir: string,
  options?: { binPath?: string; threshold?: number; timeoutMs?: number },
): Promise<AislopGateResult> {
  return {
    ran: false,
    skipped: true,
    skippedReason: POST_BUILD_GATES_DISABLED_REASON,
    score: null,
    label: 'not scored',
    scoreable: false,
    threshold: options?.threshold ?? AISLOP_REPAIR_THRESHOLD,
    needsRepair: false,
    diagnostics: [],
    repairBullets: [],
    advisory: '',
  };
}

/**
 * Convenience helper invoked by `verifyBuiltSite` after deterministic checks pass.
 * Both gates are disabled clean skips (R2-P3-S12-C1, see header),
 * so this returns no advisory notes and no repair findings.
 */
export async function runPostBuildGates(
  targetDir: string,
  options?: { aislopThreshold?: number; knipBin?: string; aislopBin?: string },
): Promise<PostBuildGatesResult> {
  const [knip, aislop] = await Promise.all([
    runKnipGate(targetDir, options?.knipBin ? { binPath: options.knipBin } : undefined),
    runAislopGate(targetDir, {
      ...(options?.aislopThreshold !== undefined ? { threshold: options.aislopThreshold } : {}),
      ...(options?.aislopBin ? { binPath: options.aislopBin } : {}),
    }),
  ]);

  const advisoryNotes: string[] = [];
  if (knip.advisory) advisoryNotes.push(knip.advisory);
  if (!aislop.needsRepair && aislop.advisory) advisoryNotes.push(aislop.advisory);

  const repairFindings: string[] = [];
  if (aislop.needsRepair) {
    const scoreText = aislop.score === null ? 'null' : String(aislop.score);
    repairFindings.push(
      `Code quality scan (aislop) scored ${scoreText}/100 (${aislop.label}) — below minimum ${String(aislop.threshold)}/100:`,
    );
    if (aislop.repairBullets.length > 0) {
      for (const bullet of aislop.repairBullets) {
        repairFindings.push(`- ${bullet}`);
      }
    } else {
      repairFindings.push('- Clean up unsafe casts, empty catch blocks, dead code, and lint warnings.');
    }
  }

  return { knip, aislop, advisoryNotes, repairFindings };
}
