/**
 * Deterministic post-build code-quality gates:
 *  - Knip dead-code / unused-export / unused-file check (advisory/warning-only)
 *  - aislop quality-score scan (feeds bounded repair when score < 60, degrades cleanly when null)
 *
 * Security & runtime rules:
 *  - Uses `execFile` with `shell: false` (never shell string interpolation).
 *  - Resolves binary paths strictly under `process.cwd()/node_modules/.bin`.
 *  - Resolves target directory with `path.resolve`.
 *  - Never passes `--include-entry-exports` to Knip.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { scrubbedChildEnv } from './geminiService.ts';

const execFileAsync = promisify(execFile);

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

function resolveLocalBin(binName: string): string {
  const safeName = binName.replace(/[^a-zA-Z0-9._-]/g, '');
  return path.resolve(process.cwd(), 'node_modules', '.bin', safeName);
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(targetPath);
    return st.isFile() || st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function dirExists(targetPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(targetPath);
    return st.isDirectory();
  } catch {
    return false;
  }
}

/** R2-P2-S12-L8: a killed process (timeout / buffer cap) must not
 * have its partial stdout accepted as a completed verdict — only a
 * clean non-zero exit (code 1 with JSON) counts. */
function execErrorWasKilled(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { killed?: unknown; signal?: unknown; code?: unknown };
  return (
    rec.killed === true ||
    (typeof rec.signal === 'string' && rec.signal.length > 0) ||
    rec.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
    rec.code === 'ETIMEDOUT'
  );
}

function extractExecStdout(err: unknown): string {
  if (err && typeof err === 'object' && 'stdout' in err) {
    const out = (err as { stdout?: unknown }).stdout;
    if (typeof out === 'string') return out;
    if (Buffer.isBuffer(out)) return out.toString('utf-8');
  }
  return '';
}

function extractExecErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : 'unknown error';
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

function buildKnipWarnings(summary: KnipIssueSummary): string[] {
  const warnings: string[] = [];
  for (const f of summary.unusedFiles) {
    warnings.push(`Unused file: ${f}`);
  }
  for (const e of summary.unusedExports) {
    const loc = e.line ? `:${String(e.line)}` : '';
    warnings.push(`Unused export: ${e.file}${loc} (${e.symbol})`);
  }
  for (const t of summary.unusedTypes) {
    const loc = t.line ? `:${String(t.line)}` : '';
    warnings.push(`Unused type: ${t.file}${loc} (${t.symbol})`);
  }
  for (const d of summary.unusedDependencies) {
    warnings.push(`Unused dependency: ${d}`);
  }
  for (const d of summary.unusedDevDependencies) {
    warnings.push(`Unused devDependency: ${d}`);
  }
  for (const u of summary.unlistedDependencies) {
    warnings.push(`Unlisted dependency: ${u}`);
  }
  for (const u of summary.unresolvedImports) {
    warnings.push(`Unresolved import: ${u.file} -> ${u.symbol}`);
  }
  return warnings;
}

/**
 * Runs Knip dead-code analysis against a project directory in advisory mode.
 * Never passes `--include-entry-exports` so entry-point exports are respected.
 */
export async function runKnipGate(
  targetDir: string,
  options?: { binPath?: string; timeoutMs?: number },
): Promise<KnipGateResult> {
  const resolvedDir = path.resolve(targetDir);
  if (!(await dirExists(resolvedDir))) {
    return {
      ran: false,
      skipped: true,
      skippedReason: 'target directory does not exist',
      issueCount: 0,
      summary: emptyKnipSummary(),
      warnings: [],
      advisory: '',
    };
  }
  if (!(await fileExists(path.join(resolvedDir, 'package.json')))) {
    return {
      ran: false,
      skipped: true,
      skippedReason: 'no package.json in target directory (static build)',
      issueCount: 0,
      summary: emptyKnipSummary(),
      warnings: [],
      advisory: '',
    };
  }
  const knipBin = options?.binPath ?? resolveLocalBin('knip');
  if (!(await fileExists(knipBin))) {
    return {
      ran: false,
      skipped: true,
      skippedReason: 'knip binary unavailable',
      issueCount: 0,
      summary: emptyKnipSummary(),
      warnings: [],
      advisory: '',
    };
  }

  // Strictly avoid --include-entry-exports.
  const args = ['--directory', resolvedDir, '--reporter', 'json'];
  let stdout = '';
  try {
    const execRes = await execFileAsync(knipBin, args, {
      timeout: options?.timeoutMs ?? GATE_TIMEOUT_MS,
      maxBuffer: GATE_MAX_BUFFER_BYTES,
      env: { ...scrubbedChildEnv(), NO_COLOR: '1' },
    });
    stdout = typeof execRes.stdout === 'string' ? execRes.stdout : '';
  } catch (err: unknown) {
    // Knip exits with code 1 when unused files/exports exist, while still
    // emitting valid JSON to stdout. R2-P2-S12-L8: a timeout/buffer
    // kill is NOT that exit — its stdout is not a verdict.
    stdout = execErrorWasKilled(err) ? '' : extractExecStdout(err);
    if (!stdout.trim()) {
      return {
        ran: false,
        skipped: true,
        skippedReason: `knip execution failed: ${extractExecErrorMessage(err)}`,
        issueCount: 0,
        summary: emptyKnipSummary(),
        warnings: [],
        advisory: '',
      };
    }
  }

  const parsed = extractJsonObject(stdout);
  if (!parsed) {
    return {
      ran: false,
      skipped: true,
      skippedReason: 'knip returned non-JSON output',
      issueCount: 0,
      summary: emptyKnipSummary(),
      warnings: [],
      advisory: '',
    };
  }

  const summary = parseKnipJsonOutput(stdout);
  const allWarnings = buildKnipWarnings(summary);
  const issueCount = summary.totalIssueCount ?? allWarnings.length;
  // R2-P2-S12-L8: cap returned warnings; issueCount stays the total.
  const warnings = allWarnings.slice(0, 200);
  const advisory =
    issueCount > 0
      ? `Knip dead-code check (${String(issueCount)} warning${issueCount === 1 ? '' : 's'}): ${allWarnings.slice(0, 6).join('; ')}${issueCount > 6 ? `; +${String(issueCount - 6)} more` : ''}`
      : '';

  return {
    ran: true,
    skipped: false,
    issueCount,
    summary,
    warnings,
    advisory,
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

function buildAislopRepairBullets(diagnostics: AislopDiagnostic[]): string[] {
  const actionable = diagnostics.filter(
    (d) =>
      d.severity !== 'info' &&
      d.rule !== 'knip/skipped' &&
      d.rule !== 'security/dependency-audit-skipped',
  );
  const chosen = actionable.length > 0 ? actionable : diagnostics.filter((d) => d.severity !== 'info');
  return chosen.slice(0, 10).map((d) => {
    const loc = d.line ? `:${String(d.line)}` : '';
    const fileLabel = d.filePath ? `${d.filePath}${loc}` : '(project)';
    return `${fileLabel} [${d.rule}]: ${d.message}`;
  });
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
 * Runs aislop code-quality scan on a project directory.
 *  - Handles `score === null` (`scoreable: false`) gracefully without failing verify.
 *  - Sets `needsRepair = true` when `score !== null && score < threshold` (default 60).
 */
export async function runAislopGate(
  targetDir: string,
  options?: { binPath?: string; threshold?: number; timeoutMs?: number },
): Promise<AislopGateResult> {
  const threshold = options?.threshold ?? AISLOP_REPAIR_THRESHOLD;
  const resolvedDir = path.resolve(targetDir);

  if (!(await dirExists(resolvedDir))) {
    return {
      ran: false,
      skipped: true,
      skippedReason: 'target directory does not exist',
      score: null,
      label: 'not scored',
      scoreable: false,
      threshold,
      needsRepair: false,
      diagnostics: [],
      repairBullets: [],
      advisory: '',
    };
  }

  // M8: mirror Knip's guard — a static-HTML project has nothing
  // scoreable, and the scan can only return score: null. Skip before
  // spawning the (up to 30 s) subprocess when the dir has no
  // package.json AND no scoreable JS/TS files.
  const scoreableWalk = await hasScoreableJsTsFilesDetailed(resolvedDir);
  // R2-P2-S12-L8: bound-hit is unknown, not static — run the scan and
  // let aislop decide instead of skipping on a false "static" verdict.
  if (
    !(await fileExists(path.join(resolvedDir, 'package.json'))) &&
    !scoreableWalk.scoreable &&
    !scoreableWalk.boundHit
  ) {
    return {
      ran: false,
      skipped: true,
      skippedReason: 'no package.json and no scoreable JS/TS files in target directory (static build; walk bound: depth 12, 20000 entries)',
      score: null,
      label: 'not scored',
      scoreable: false,
      threshold,
      needsRepair: false,
      diagnostics: [],
      repairBullets: [],
      advisory: '',
    };
  }

  const aislopBin = options?.binPath ?? resolveLocalBin('aislop');
  if (!(await fileExists(aislopBin))) {
    return {
      ran: false,
      skipped: true,
      skippedReason: 'aislop binary unavailable',
      score: null,
      label: 'not scored',
      scoreable: false,
      threshold,
      needsRepair: false,
      diagnostics: [],
      repairBullets: [],
      advisory: '',
    };
  }

  const args = ['scan', resolvedDir, '--json'];
  let stdout = '';
  try {
    const execRes = await execFileAsync(aislopBin, args, {
      timeout: options?.timeoutMs ?? GATE_TIMEOUT_MS,
      maxBuffer: GATE_MAX_BUFFER_BYTES,
      env: { ...scrubbedChildEnv(), NO_COLOR: '1' },
    });
    stdout = typeof execRes.stdout === 'string' ? execRes.stdout : '';
  } catch (err: unknown) {
    stdout = execErrorWasKilled(err) ? '' : extractExecStdout(err);
    if (!stdout.trim()) {
      return {
        ran: false,
        skipped: true,
        skippedReason: `aislop execution failed: ${extractExecErrorMessage(err)}`,
        score: null,
        label: 'not scored',
        scoreable: false,
        threshold,
        needsRepair: false,
        diagnostics: [],
        repairBullets: [],
        advisory: '',
      };
    }
  }

  const report = parseAislopJsonOutput(stdout);
  if (!report) {
    return {
      ran: false,
      skipped: true,
      skippedReason: 'aislop returned non-JSON output',
      score: null,
      label: 'not scored',
      scoreable: false,
      threshold,
      needsRepair: false,
      diagnostics: [],
      repairBullets: [],
      advisory: '',
    };
  }

  if (report.score === null || !report.scoreable) {
    return {
      // VER-L7: a null score means the gate did NOT run to a verdict —
      // the old `ran: true` let callers treat "no scoreable files" as a
      // passed gate.
      ran: false,
      skipped: true,
      skippedReason: 'aislop score is null (no scoreable JS/TS source files)',
      score: null,
      label: report.label,
      scoreable: false,
      threshold,
      needsRepair: false,
      diagnostics: report.diagnostics,
      repairBullets: [],
      advisory: '',
    };
  }

  const needsRepair = report.score < threshold;
  const repairBullets = buildAislopRepairBullets(report.diagnostics);
  const advisory = needsRepair
    ? `aislop score ${String(report.score)}/100 (${report.label}) is below ${String(threshold)}/100`
    : repairBullets.length > 0
      ? `aislop quality score ${String(report.score)}/100 (${report.label})`
      : '';

  return {
    ran: true,
    skipped: false,
    score: report.score,
    label: report.label,
    scoreable: true,
    threshold,
    needsRepair,
    diagnostics: report.diagnostics,
    repairBullets,
    advisory,
  };
}

/**
 * Convenience helper invoked by `verifyBuiltSite` after deterministic checks pass.
 * Runs Knip (if package.json exists) and aislop in parallel.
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
