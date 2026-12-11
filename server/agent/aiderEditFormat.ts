// Aider SEARCH/REPLACE edit format (Aider-AI/aider, Apache-2.0).
//
// Aider lets an LLM express a file edit as a small SEARCH/REPLACE block
// instead of returning the whole file. The site's parallel coders run on
// Gemini (cheap chain), and Aider's own docs pick the *diff-fenced* variant
// for the Gemini family — the file path goes on the first line INSIDE the
// fence, because Gemini models often fail to place the path before the
// fence (the plain `diff` variant). So this module parses BOTH shapes:
//
//   diff-fenced (what the coder prompt asks for):
//   ```<lang>
//   <path>
//   <<<<<<< SEARCH
//   <exact lines from the existing file>
//   =======
//   <replacement lines>
//   >>>>>>> REPLACE
//   ```
//
//   diff (accepted for robustness — path on the line before the fence):
//   <path>
//   ```<lang>
//   <<<<<<< SEARCH
//   ...
//   =======
//   ...
//   >>>>>>> REPLACE
//   ```
//
// Rules (Aider's, kept deliberately strict — Aider itself DISABLED its
// fuzzy matcher because fuzzy application silently misplaces edits):
// - SEARCH must match the file content EXACTLY, character for character,
//   and exactly ONCE. Zero matches or ambiguous (2+) matches fail the
//   file; the main agent finishes it. No fuzzy/whitespace-tolerant apply.
// - An empty SEARCH block means "create this file" (Aider convention):
//   applyAiderEdits returns the REPLACE text when the base content is
//   empty, and fails when the file already has content.
// - Only files in the coder's assigned part are ever touched — the caller
//   filters by its allow-list, exactly like parseCoderOutput does.

export interface AiderEdit {
  /** Workspace-relative path, leading slashes stripped. */
  file: string;
  /** Exact text to find in the existing file ('' = create the file). */
  search: string;
  /** Replacement text. */
  replace: string;
}

const SEARCH_MARK = /^<{5,9}\s*SEARCH\s*$/;
const DIVIDER_MARK = /^={5,9}\s*$/;
const REPLACE_MARK = /^>{5,9}\s*REPLACE\s*$/;

/** A line that can be a file path: one token, no spaces, looks like a path. */
function looksLikePath(line: string): boolean {
  const t = line.trim();
  return t.length > 0 && !/\s/.test(t) && (t.includes('/') || t.includes('.'));
}

function normFile(f: string): string {
  return f.trim().replace(/^[/\\]+/, '').replace(/\\/g, '/');
}

/** Resolve a coder-supplied Aider path against the part's allowed files
 * (H15 — same tolerance as the whole-file parser's resolveAllowedPath):
 * exact match case-insensitively, else a unique-basename fallback, so
 * `./src/components/X.tsx`, `Src/Components/X.tsx` and
 * `src\components\X.tsx` all resolve instead of being silently dropped.
 * Returns the exact allowed path, or null. */
function resolveAiderPath(raw: string, allowedFiles: string[]): string | null {
  const f = normFile(raw).replace(/^\.\/+/, '');
  if (!f) return null;
  const lower = f.toLowerCase();
  for (const a of allowedFiles) if (a.toLowerCase() === lower) return a;
  const base = lower.split('/').pop() || lower;
  const hits = allowedFiles.filter((a) => (a.toLowerCase().split('/').pop() || a.toLowerCase()) === base);
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Parse Aider SEARCH/REPLACE blocks out of a coder's reply. Returns only
 * blocks whose file is in `allowedFiles` when given (same allow-list
 * semantics as parseCoderOutput — a worker never edits outside its part).
 * Blocks that do not parse cleanly are skipped, never half-applied.
 */
export function parseAiderEdits(text: string, allowedFiles?: string[]): AiderEdit[] {
  const allowed = allowedFiles ?? null;
  const out: AiderEdit[] = [];
  if (!text) return out;
  // R2-P1-S13-M1: an extensionless root file (Dockerfile, Makefile,
  // README) has neither '/' nor '.', so looksLikePath rejects it and
  // the block is silently dropped before the tolerant resolver ever
  // runs. A candidate line also counts as a path when it matches an
  // allowed file (exact / case-insensitive / basename) — allow-list
  // membership is checked before the shape heuristic.
  const isPathLine = (line: string): boolean => {
    if (SEARCH_MARK.test(line)) return false;
    if (looksLikePath(line)) return true;
    return allowed !== null && resolveAiderPath(line, allowed) !== null;
  };

  // Fenced blocks: 3+ backticks, optional language tag, content, closing fence.
  const fenceRe = /`{3,}[^\n]*\n([\s\S]*?)`{3,}/g;
  let fm: RegExpExecArray | null;
  while ((fm = fenceRe.exec(text))) {
    const block = fm[1];
    const fenceStart = fm.index;
    const lines = block.split('\n');
    // Drop the trailing empty segment produced by the newline before the
    // closing fence (it is a terminator, not content).
    if (lines.length && lines[lines.length - 1] === '') lines.pop();

    let file = '';
    let cursor = 0;
    // diff-fenced: path is the first line inside the fence.
    if (lines.length && isPathLine(lines[0])) {
      file = normFile(lines[0]);
      cursor = 1;
    } else {
      // diff: path is the last path-like line before the fence.
      const before = text.slice(0, fenceStart).split('\n').reverse();
      for (const l of before) {
        if (l.trim() === '') continue;
        if (isPathLine(l)) file = normFile(l);
        break;
      }
      if (!file) continue;
    }

    // Find the three markers from the cursor onward.
    let searchIdx = -1;
    let dividerIdx = -1;
    let replaceIdx = -1;
    for (let i = cursor; i < lines.length; i++) {
      if (searchIdx < 0 && SEARCH_MARK.test(lines[i])) { searchIdx = i; continue; }
      if (searchIdx >= 0 && dividerIdx < 0 && DIVIDER_MARK.test(lines[i])) { dividerIdx = i; continue; }
      if (dividerIdx >= 0 && REPLACE_MARK.test(lines[i])) { replaceIdx = i; break; }
    }
    if (searchIdx < 0 || dividerIdx < 0 || replaceIdx < 0) continue;

    const seg = (arr: string[]): string => {
      if (arr.length && arr[arr.length - 1] === '') arr.pop();
      return arr.join('\n');
    };
    const search = seg(lines.slice(searchIdx + 1, dividerIdx));
    const replace = seg(lines.slice(dividerIdx + 1, replaceIdx));
    // H15: route the path through the tolerant resolver — an exact-match
    // filter dropped `./src/...`, wrong-case and backslash spellings.
    if (allowed) {
      const resolved = resolveAiderPath(file, allowed);
      if (!resolved) continue;
      file = resolved;
    }
    out.push({ file, search, replace });
  }
  return out;
}

/** Count non-overlapping occurrences of `needle` in `haystack` (exported: the live replace tools share the Aider exactly-once rule — see geminiService.ts). */
export function countExactOccurrences(haystack: string, needle: string): number {
  let n = 0;
  let j = haystack.indexOf(needle, 0);
  while (j >= 0) {
    n++;
    j = haystack.indexOf(needle, j + needle.length);
  }
  return n;
}

/**
 * Apply Aider edits to one file's content, in order. Throws on the first
 * edit whose SEARCH text is missing or ambiguous (matches 0 or 2+ times)
 * — the caller treats the file as failed and the main agent finishes it.
 * Pure function: no disk or network access, safe to unit-test.
 */
export function applyAiderEdits(content: string, edits: AiderEdit[]): string {
  let out = content;
  for (const e of edits) {
    if (e.search === '') {
      // Aider convention: empty SEARCH creates the file.
      if (out !== '') throw new Error(`Aider edit to ${e.file}: empty SEARCH but the file already has content.`);
      out = e.replace;
      continue;
    }
    const n = countExactOccurrences(out, e.search);
    if (n === 0) throw new Error(`Aider edit to ${e.file}: SEARCH text not found (must match exactly, character for character).`);
    if (n > 1) throw new Error(`Aider edit to ${e.file}: SEARCH text matches ${String(n)} places — include more surrounding lines to make it unique.`);
    const i = out.indexOf(e.search);
    out = out.slice(0, i) + e.replace + out.slice(i + e.search.length);
  }
  return out;
}

/**
 * Recover raw file content from a `view_file` tool result. view_file
 * prefixes every line with its (1-based) line number — `N: <line>` — under
 * a 3-line header, so stripping is exact: the expected number for each
 * line is known (Showing lines S..E), and any line whose prefix does not
 * match its expected number returns null instead of corrupting content.
 *
 * H1: view_file caps an uncapped read at 160 lines and appends a
 * `[... N more lines — ...]` trailer line, so a capped read has one MORE
 * body line than the declared range. That trailer is tolerated (and
 * dropped) here — only when the body is exactly one line over the range,
 * so a genuine content line that happens to look like the trailer is
 * never eaten — and its count must agree with the "Total Lines" header
 * when that header parses.
 */
export function stripViewFileLineNumbers(viewOutput: string): string | null {
  if (typeof viewOutput !== 'string') return null;
  const lines = viewOutput.split('\n');
  if (lines.length < 3) return null;
  if (!lines[0].startsWith('File Path:')) return null;
  const m = /^Showing lines (\d+) to (\d+)$/.exec(lines[2].trim());
  if (!m) return null;
  const start = Number.parseInt(m[1], 10);
  const end = Number.parseInt(m[2], 10);
  const body = lines.slice(3);
  // H1: tolerate the capped-read trailer (see docstring above).
  if (body.length === end - start + 2) {
    const trailer = /^\[\.\.\. (\d+) more lines/.exec(body[body.length - 1] ?? '');
    if (!trailer) return null;
    const totalM = /^Total Lines: (\d+)$/.exec(lines[1].trim());
    if (totalM) {
      const total = Number.parseInt(totalM[1], 10);
      if (Number.parseInt(trailer[1] ?? '', 10) !== total - end) return null;
    }
    body.pop();
  }
  if (body.length !== end - start + 1) return null;
  const raw: string[] = [];
  for (let k = 0; k < body.length; k++) {
    const expected = start + k;
    const lm = /^(\d+): ?(.*)$/.exec(body[k]);
    if (!lm || Number.parseInt(lm[1], 10) !== expected) return null;
    raw.push(lm[2]);
  }
  return raw.join('\n');
}

/**
 * Prompt section appended to the parallel-coder system prompt. Teaches the
 * worker Aider's diff-fenced SEARCH/REPLACE format for SMALL edits to
 * EXISTING files; whole-file `--- FILE: ---` blocks stay mandatory for
 * new files, and a file must use one format or the other in a single reply
 * (whole-file wins if both appear).
 */
export const AIDER_EDIT_FORMAT_INSTRUCTIONS = [
  'SMALL EDITS — AIDER SEARCH/REPLACE BLOCKS (preferred for tiny changes to an EXISTING file; saves output tokens):',
  '```<lang>',
  '<path — the file, FIRST line inside the fence>',
  '<<<<<<< SEARCH',
  '<exact lines from the existing file, copied character for character>',
  '=======',
  '<replacement lines>',
  '>>>>>>> REPLACE',
  '```',
  'Rules: SEARCH must match EXACTLY ONE place in the file — include enough surrounding lines to make it unique. One block per change; several blocks per file are fine. Empty SEARCH with a full file body creates a NEW file. NEW files still use the --- FILE: --- whole-file blocks above; never emit both formats for the same file in one reply.',
].join('\n');
