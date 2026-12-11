// Alibaba Open Code Review (OCR) — DELEGATION mode only. Report Part 1 #1.
//
// Repo: https://github.com/alibaba/open-code-review (Apache-2.0, Go CLI).
// (Alibaba's project — identified by that URL and licence, not by name
// alone; there are unrelated projects with similar names.)
//
// DEAD CODE — DO NOT RE-WIRE. OCR delegation was REMOVED from the
// product (R1 H4): no production caller exists, the routing matrix no
// longer directs the model to the open-code-review-delegate skill, and
// that skill says NOT AVAILABLE. This module is kept ONLY because
// scripts/ocr-delegation-proof.mts pins its delegation commands and
// version floor (a regression guard that the removal stays complete);
// nothing in production imports or calls it, and `ocrReviewBriefSection`
// is never appended to any reviewer-pass brief. If delegation is ever
// reconsidered, re-derive it from the R1 H4 decision — do not simply
// re-wire this module believing it is the live review path.
//
// What the module did, for the record: OCR controlled file selection,
// bundling and rule matching (`ocr delegate preview` + `ocr delegate
// rule <files...>`); the site's own agent did the review judgement with
// its existing free models (Gemini / OpenRouter free). No separate LLM
// configuration or API key is needed in OCR, and no paid endpoint is
// ever pointed at. It was never a SAST scanner, so the separate
// security scan (security-audit skill) stays in place.
//
// The CLI is a Go binary and may be absent. Every function here degrades
// gracefully: binary missing, version too old, or a failing delegate
// command all return { available: false, skippedReason } — never throw,
// never fail a build, never block delivery.
//
// Version floor: the September 2026 advisory (rule files could pull host
// files into the prompt) was fixed in 1.11.1, so any `ocr` binary older
// than 1.11.1 is refused. Install with `npm i -g @alibaba-group/open-code-review`.
//
// No token-ratio claim is made anywhere in this module, its skill, or its
// tests: the vendor's token-ratio figure is unverified and must not be
// asserted.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFilePromise = promisify(execFile);

/** Minimum `ocr` version (Sept 2026 advisory fix). Older binaries are refused. */
export const OCR_MIN_VERSION = '1.11.1';
/** The only OCR project this integration uses (Alibaba, Apache-2.0). */
export const OCR_REPO_URL = 'https://github.com/alibaba/open-code-review';

const OCR_VERSION_TIMEOUT_MS = 10000;
const OCR_DELEGATE_TIMEOUT_MS = 60000;
const MAX_DELEGATE_FILES = 20;
const MAX_RULES_CHARS = 4000;

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'Unknown error';
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'ENOENT';
}

function capText(text: string, n: number): string {
  const t = text.trim();
  return t.length <= n ? t : `${t.slice(0, n)}…`;
}

/** Parse the `ocr` version from `ocr --version` output, or null.
 * R2-P2-S11-L6: anchored to the `ocr version` label (or a bare
 * whole-output version) — the first `x.y.z` anywhere let another
 * component's version (e.g. a runtime version printed first)
 * satisfy the 1.11.1 advisory floor for an older ocr.
 * R2-P3-S11-L6: the label must be `ocr version` (or `ocr vX.Y.Z`)
 * specifically — any `ocr` mention followed within 30 chars by a
 * version let "ocr (built with go 1.22.0) version 1.9.0" parse as
 * the runtime's 1.22.0 and satisfy the floor for an older binary. */
export function parseOcrVersion(output: string): string | null {
  const labelled = /\bocr\s+version\b[^0-9\n]{0,20}?(\d+)\.(\d+)\.(\d+)/i.exec(output)
    ?? /\bocr\s+v(\d+)\.(\d+)\.(\d+)/i.exec(output);
  if (labelled) return `${labelled[1]}.${labelled[2]}.${labelled[3]}`;
  const bare = /^\s*v?(\d+)\.(\d+)\.(\d+)\s*$/.exec(output);
  return bare ? `${bare[1]}.${bare[2]}.${bare[3]}` : null;
}

/** Compare two `x.y.z` versions: -1 / 0 / 1. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export interface OcrBinary {
  available: boolean;
  bin?: string;
  version?: string;
  skippedReason?: string;
}

/**
 * Resolve the `ocr` binary: $OCR_CLI_PATH when set, else `ocr` on PATH.
 * Refuses binaries older than OCR_MIN_VERSION and binaries whose version
 * cannot be determined (the advisory fix cannot be confirmed for them).
 */
export async function resolveOcrBinary(): Promise<OcrBinary> {
  const bin = (process.env.OCR_CLI_PATH || 'ocr').trim() || 'ocr';
  let stdout: string;
  try {
    ({ stdout } = await execFilePromise(bin, ['--version'], { timeout: OCR_VERSION_TIMEOUT_MS }));
  } catch (err: unknown) {
    if (isEnoent(err)) {
      return {
        available: false,
        skippedReason: 'ocr CLI is not installed on this host (install with `npm i -g @alibaba-group/open-code-review` to enable delegation review). The normal reviewer pass runs instead.',
      };
    }
    return { available: false, skippedReason: `ocr version check failed: ${capText(errText(err), 200)}` };
  }
  const version = parseOcrVersion(stdout);
  if (!version) {
    return { available: false, skippedReason: `Could not determine the ocr version from "${capText(stdout, 120)}" — refusing to run it without confirming >= ${OCR_MIN_VERSION}.` };
  }
  if (compareVersions(version, OCR_MIN_VERSION) < 0) {
    return { available: false, version, skippedReason: `ocr ${version} is older than the required ${OCR_MIN_VERSION} (September 2026 advisory fix) — upgrade with \`npm i -g @alibaba-group/open-code-review\`. The normal reviewer pass runs instead.` };
  }
  return { available: true, bin, version };
}

export interface OcrDelegationResult {
  available: boolean;
  skippedReason?: string;
  version?: string;
  /** Files OCR's deterministic selection chose for review (may be empty). */
  files: string[];
  /** Rule text OCR resolved for those files (may be empty). */
  rulesText: string;
  /** Short human-readable note for logs / the review brief. */
  note: string;
}

/** A line in `ocr delegate preview` output counts as a file only with a
 * path separator or a known source-file extension — so a version-like
 * line ("1.11.1") is not mistaken for a selected file. */
const DELEGATE_FILE_EXT_RE = /\.(tsx?|jsx?|mts|cts|js|css|scss|html|json|md|py|go|java|kt|kts|rs|c|cc|cpp|h|hpp|vue|svelte|yaml|yml|toml|xml|sh)$/i;

/** A delegate-preview entry counts as a file only with a path
 * separator or a known source extension, no whitespace, and no
 * leading dash (flag-shaped entries are never file paths).
 * R2-P3-S11-L6: absolute paths and parent-escaping (`..`) entries
 * are rejected too — delegate files are repo-relative, and
 * "../etc/passwd" / "/etc/passwd" must never reach the argv. */
function isDelegateFilePath(entry: string): boolean {
  if (entry.length === 0 || entry.startsWith('-') || /\s/.test(entry)) return false;
  if (entry.startsWith('/') || entry.startsWith('\\') || entry.startsWith('~') || /^[A-Za-z]:/.test(entry)) return false;
  if (entry.split(/[/\\]/).includes('..')) return false;
  return entry.includes('/') || DELEGATE_FILE_EXT_RE.test(entry);
}

/** Exported for tests (R2-P3-S11-L6 path-filter pins). */
export function parseDelegateFiles(stdout: string): string[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const list = Array.isArray(parsed)
      ? parsed
      : (typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { files?: unknown }).files)
        ? (parsed as { files: unknown[] }).files
        : null);
    if (list) {
      // R2-P2-S11-L6: JSON entries get the same shape filter as line
      // entries, plus a leading-dash reject — a "-rf"-style entry
      // would be parsed as a CLI flag by `ocr delegate rule`.
      return list.filter((f): f is string => typeof f === 'string' && isDelegateFilePath(f.trim())).map((f) => f.trim());
    }
  } catch {
    // Not JSON — fall through to line parsing.
  }
  // Line-based fallback: keep lines that look like repo file paths.
  // L2 quirk (slice 11): the old test was "contains / or ." — a bare
  // version-like line in non-JSON preview output (e.g. "1.11.1") counted
  // as a file and was passed to `ocr delegate rule`, which then failed
  // and returned the bogus entry with empty rules. A line now counts
  // only with a real path separator or a known source-file extension.
  return trimmed
    .split('\n')
    .map((l) => l.trim().replace(/^[*-]\s+/, ''))
    .filter(isDelegateFilePath);
}

/**
 * Run OCR's delegation pipeline in `cwd` (a checkout with the changes to
 * review — OCR needs Git >= 2.41 for diff/file selection):
 *   1. `ocr delegate preview` — deterministic file selection.
 *   2. `ocr delegate rule <files...>` — rule resolution for those files.
 * The caller (the site's agent) does the review judgement itself from the
 * returned files + rules, using its own free models. No LLM is configured
 * in OCR and no key is needed. Never throws; any failure is a skip.
 */
export async function runOcrDelegation(opts: { cwd: string }): Promise<OcrDelegationResult> {
  const binary = await resolveOcrBinary();
  if (!binary.available || !binary.bin || !binary.version) {
    return {
      available: false,
      skippedReason: binary.skippedReason ?? 'ocr CLI is unavailable.',
      version: binary.version,
      files: [],
      rulesText: '',
      note: binary.skippedReason ?? 'ocr CLI is unavailable.',
    };
  }
  const { bin, version } = binary;
  let previewOut: string;
  try {
    ({ stdout: previewOut } = await execFilePromise(bin, ['delegate', 'preview'], {
      cwd: opts.cwd,
      timeout: OCR_DELEGATE_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
    }));
  } catch (err: unknown) {
    if (isEnoent(err)) {
      return { available: false, version, files: [], rulesText: '', skippedReason: 'ocr CLI disappeared between the version check and the delegate run.', note: 'ocr CLI disappeared between the version check and the delegate run.' };
    }
    return {
      available: false,
      version,
      files: [],
      rulesText: '',
      skippedReason: `ocr delegate preview failed (this usually means the directory is not a git checkout): ${capText(errText(err), 200)}`,
      note: 'ocr delegate preview failed — the normal reviewer pass runs instead.',
    };
  }
  const files = parseDelegateFiles(previewOut).slice(0, MAX_DELEGATE_FILES);
  if (files.length === 0) {
    return {
      available: true,
      version,
      files: [],
      rulesText: '',
      note: 'ocr delegate preview selected no files to review.',
    };
  }
  let rulesText = '';
  try {
    const { stdout } = await execFilePromise(bin, ['delegate', 'rule', ...files], {
      cwd: opts.cwd,
      timeout: OCR_DELEGATE_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
    });
    rulesText = capText(stdout, MAX_RULES_CHARS);
  } catch (err: unknown) {
    // Rule resolution failing must not lose the file selection: the agent
    // can still review the selected files with the code-review skill.
    rulesText = '';
    return {
      available: true,
      version,
      files,
      rulesText,
      note: `ocr delegate rule failed (${capText(errText(err), 150)}) — reviewing the ${String(files.length)} selected file(s) without OCR rules.`,
    };
  }
  return {
    available: true,
    version,
    files,
    rulesText,
    note: `ocr ${version} (delegation) selected ${String(files.length)} file(s) with rules.`,
  };
}

/**
 * Short section appended to the reviewer-pass brief when delegation ran.
 * Empty when OCR was unavailable — the brief is unchanged then.
 * DEAD CODE (L2, slice 11): delegation was removed (R1 H4) and no
 * production caller ever calls this — kept only so the pinned proof
 * script (scripts/ocr-delegation-proof.mts) can assert the removal
 * stays complete. Do not re-wire it into the reviewer brief.
 */
export function ocrReviewBriefSection(result: OcrDelegationResult): string {
  if (!result.available || result.files.length === 0) return '';
  const lines = [
    `Open Code Review delegation (ocr ${result.version ?? ''}, second reviewer — not a replacement for this review):`,
    `Files OCR selected for review: ${result.files.join(', ')}`,
  ];
  if (result.rulesText) lines.push(`Rules OCR resolved for those files:\n${result.rulesText}`);
  lines.push('Pay extra attention to the selected files and the resolved rules above; report any issue with file + line.');
  return lines.join('\n');
}
