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
  // C18-H1: session-prefixed coder path vs bare allowed (or vice versa)
  // must resolve by path suffix before the basename fallback, or a part
  // owning two same-basename files (components/index + pages/index)
  // resolves BOTH to null. Longest suffix match wins; a tie is ambiguous.
  const suffixHits = allowedFiles.filter((a) => {
    const al = a.toLowerCase();
    return lower.endsWith(`/${al}`) || al.endsWith(`/${lower}`);
  });
  if (suffixHits.length > 0) {
    suffixHits.sort((x, y) => y.length - x.length);
    if (suffixHits.length === 1 || suffixHits[0].length > suffixHits[1].length) return suffixHits[0];
    return null;
  }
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

  // R2-P2-S13-M2: parse fences LINE-WISE. The old lazy regex stopped
  // at the first run of 3+ backticks anywhere, so a markdown fence
  // inside SEARCH/REPLACE content (editing a README / prompt string)
  // truncated the block — and a longer outer fence did not help,
  // because the closer needed neither the opening length nor its own
  // line. Now the opening fence records its backtick count and the
  // closing fence must be a line of at least that many backticks and
  // nothing else, so ```` ```` ```` around ``` content parses whole.
  const allLines = text.split('\n');
  const FENCE_OPEN = /^\s{0,3}(`{3,})[^`]*$/;
  const FENCE_CLOSE = /^\s{0,3}(`{3,})\s*$/;
  let li = 0;
  while (li < allLines.length) {
    const open = FENCE_OPEN.exec(allLines[li] ?? '');
    if (!open) {
      li++;
      continue;
    }
    const fenceLen = (open[1] ?? '').length;
    const fenceStartLine = li;
    li++;
    const blockLines: string[] = [];
    let closed = false;
    while (li < allLines.length) {
      const close = FENCE_CLOSE.exec(allLines[li] ?? '');
      if (close && (close[1] ?? '').length >= fenceLen) {
        closed = true;
        li++;
        break;
      }
      blockLines.push(allLines[li] ?? '');
      li++;
    }
    // R2-P3-S13-L1: a stray/unclosed fence in coder prose swallows a
    // later valid block — the valid block's opening ```ts line is not
    // a closer (info string), so it lands in blockLines and the valid
    // block's closing fence terminates the stray one. When the
    // collected region contains a nested fence-open followed by a
    // path + SEARCH marker (or SEARCH directly, the diff shape) and
    // no SEARCH marker appears before that nested open, the outer
    // fence was prose: restart parsing at the nested open. A genuine
    // block whose SEARCH content contains a fence has its SEARCH
    // marker before the nested open, so it is never restarted.
    let restartAt = -1;
    for (let i = 0; i < blockLines.length; i++) {
      const l = blockLines[i] ?? '';
      if (SEARCH_MARK.test(l)) break;
      if (!FENCE_OPEN.test(l) || FENCE_CLOSE.test(l)) continue;
      let j = i + 1;
      while (j < blockLines.length && (blockLines[j] ?? '').trim() === '') j++;
      const after = blockLines[j] ?? '';
      if (SEARCH_MARK.test(after)) { restartAt = i; break; }
      if (isPathLine(after)) {
        let k = j + 1;
        while (k < blockLines.length && (blockLines[k] ?? '').trim() === '') k++;
        if (k < blockLines.length && SEARCH_MARK.test(blockLines[k] ?? '')) { restartAt = i; break; }
      }
    }
    if (restartAt >= 0) {
      li = fenceStartLine + 1 + restartAt;
      continue;
    }
    if (!closed) break; // unterminated fence — never half-apply
    const lines = blockLines;

    let file = '';
    let cursor = 0;
    // diff-fenced: path is the first line inside the fence.
    if (lines.length && isPathLine(lines[0] ?? '')) {
      file = normFile(lines[0] ?? '');
      cursor = 1;
    } else {
      // diff: path is the last path-like line before the fence.
      for (let b = fenceStartLine - 1; b >= 0; b--) {
        const l = allLines[b] ?? '';
        if (l.trim() === '') continue;
        if (isPathLine(l)) file = normFile(l);
        break;
      }
      if (!file) continue;
    }

    // R2-P2-S13-L2: loop the marker scan — several SEARCH/REPLACE
    // blocks for one file inside a single fence all parse (the old
    // parser kept only the first and silently dropped the rest). A
    // path line before a later block re-targets that block.
    while (cursor < lines.length) {
      while (cursor < lines.length && (lines[cursor] ?? '').trim() === '') cursor++;
      if (cursor >= lines.length) break;
      if (isPathLine(lines[cursor] ?? '')) {
        // Only treat it as a path when a SEARCH marker follows it
        // (otherwise it is stray prose between blocks).
        let nxt = cursor + 1;
        while (nxt < lines.length && (lines[nxt] ?? '').trim() === '') nxt++;
        if (nxt < lines.length && SEARCH_MARK.test(lines[nxt] ?? '')) {
          file = normFile(lines[cursor] ?? '');
          cursor = nxt;
        }
      }
      let searchIdx = -1;
      let dividerIdx = -1;
      let replaceIdx = -1;
      for (let i = cursor; i < lines.length; i++) {
        if (searchIdx < 0 && SEARCH_MARK.test(lines[i] ?? '')) { searchIdx = i; continue; }
        if (searchIdx >= 0 && dividerIdx < 0 && DIVIDER_MARK.test(lines[i] ?? '')) { dividerIdx = i; continue; }
        if (dividerIdx >= 0 && REPLACE_MARK.test(lines[i] ?? '')) { replaceIdx = i; break; }
      }
      if (searchIdx < 0 || dividerIdx < 0 || replaceIdx < 0) break;
      // R2-P2-S13-L1: the marker lines delimit the segments exactly —
      // no trailing-blank pop. A segment ending in a blank line keeps
      // it ('keep' + blank line is 'keep\n\n'), and a segment that is
      // exactly one blank line is '\n', NOT '' — '' is reserved for
      // the empty-SEARCH create convention (no lines at all between
      // the markers), so a blank-line edit can never be misread as a
      // create. Joining lines with '\n' drops the final line's
      // terminator; when that final line is blank, its terminator is
      // content, so it is restored.
      const seg = (arr: string[]): string => {
        if (arr.length === 0) return '';
        const joined = arr.join('\n');
        return arr[arr.length - 1] === '' ? `${joined}\n` : joined;
      };
      const search = seg(lines.slice(searchIdx + 1, dividerIdx));
      const replace = seg(lines.slice(dividerIdx + 1, replaceIdx));
      let editFile = file;
      // H15: route the path through the tolerant resolver — an exact-match
      // filter dropped `./src/...`, wrong-case and backslash spellings.
      if (allowed) {
        const resolved = resolveAiderPath(editFile, allowed);
        if (!resolved) {
          cursor = replaceIdx + 1;
          continue;
        }
        editFile = resolved;
      }
      out.push({ file: editFile, search, replace });
      cursor = replaceIdx + 1;
    }
  }
  return out;
}

/** Count occurrences of `needle` in `haystack`, INCLUDING overlapping
 * ones (exported: the live replace tools share the Aider exactly-once
 * rule — see geminiService.ts). R2-P2-S13-L3: an empty needle returns
 * 0 (the old loop never advanced and hung forever), and overlapping
 * matches count ('aa' in 'aaa' is 2) so the exactly-once guard
 * refuses an ambiguous target instead of editing the first position. */
export function countExactOccurrences(haystack: string, needle: string): number {
  if (needle === '') return 0;
  let n = 0;
  let j = haystack.indexOf(needle, 0);
  while (j >= 0) {
    n++;
    j = haystack.indexOf(needle, j + 1);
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
    if (e.search === '' || (e.search === '\n' && out === '')) {
      // Aider convention: empty SEARCH creates the file. Coders also
      // emit the create shape with one blank line between the markers
      // (search '\n' after L1) — on an EMPTY base that is still a
      // create; on a non-empty base '\n' is a literal blank-line
      // search and goes through the exact-once path below.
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
