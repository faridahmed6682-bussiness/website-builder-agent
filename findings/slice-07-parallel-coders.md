> **HISTORICAL (2026-12-02 audit)** — most findings here are long fixed; do not read as current truth. Current audit state lives in the pass reports.

# Slice 7 — Parallel coders + planner — READ-ONLY audit

## Summary (3 lines)

- Files read: `server/agent/parallelBuild.ts` (whole, ~1186 lines), `server/agent/websiteDeployer.ts` (whole, 1214 lines), `server/agent/aiderEditFormat.ts` (whole, supporting — the Aider read path the merge depends on). No commands run; no files other than this one written.
- Findings: **1 Critical, 4 High, 9 Medium, 8 Low.** No finding is provably a regression of the 4x final audit (313 findings, fixed at `c082c98`) — merge provenance could not be verified without git (forbidden in this checkout), and nothing in the code shows a previously-fixed bug returning. The `6d305fb` placement fix is **incomplete, not regressed**: `sessionTargetFile` correctly session-scopes bare `src/...` paths, but the splitter itself manufactures session-less `projects/...` paths that the fix passes through untouched (C1).
- Headline: a shop build's bare HTML pages (`products.html`, `cart.html`, …) are written to the **global** `projects/` dir — shared across sessions and invisible to the session preview — while the shared `shop.js`/`shop.css` the pages link to are **silently dropped** from the plan; and a multi-file part that truncates at the fixed 8000-token cap retries at the same cap on a weaker chain, so the retry cannot recover.

## Direct answers to the slice questions

- **Does a zero-write coder always get one retry, on which chain?** Almost always: exactly one retry, on `cheapChain()` (`parallelBuild.ts:987-988`, `:1015`), including for rejected (thrown) first attempts. Exceptions: no retry if the user cancelled between pass 1 and the retry (`:988`); no retry if the run never started (`n < 2`, cancelled before launch). A part that wrote ≥1 file is **never** retried, however many files are still missing — the main agent finishes those. The retry re-runs even when the first failure was a deterministic write denial (same write, same denial), and it repeats the same 8000-token cap, so truncation and denial failures are retried verbatim (H2, M1).
- **Race conditions between parallel coders writing the same file?** None in this file's own flow: coders run concurrently but only produce text (`Promise.allSettled`, `:721-745`); the merge is strictly sequential in part order (`:925+`), parts are disjoint by construction, and `writtenSet` guards re-writes. Two narrow holes: dual spellings of one target (`src/x` vs `projects/<session>/src/x`) map to the same disk file and are not deduped (M9); whether the main-agent loop can write concurrently while `runParallelCoders` runs could not be verified — the hook site in `geminiService.ts` is outside this slice.
- **"Wrote nothing" label accuracy:** accurate for `wroteAny === false`, but it does not distinguish "parsed nothing" from "parsed fine, every write denied" (only `failureReason` does, and it is lossy — M4), and the success count `wrote X/Y files` (`:912-914`) counts intra-part duplicate filenames as written even though only one disk write happened (L8).

## Critical

### C1 — Bare-HTML planner paths land in the GLOBAL `projects/` dir, not the session dir (cross-session overwrite, preview miss)
- **Location:** `server/agent/parallelBuild.ts:163-166` (`normalizePlanFile`) vs `:824-827` (`sessionTargetFile`).
- **What breaks:** `normalizePlanFile` rewrites any bare `*.html` to `projects/<file>` with **no session segment** (`products.html` → `projects/products.html`). `sessionTargetFile` then returns anything starting with `projects/` unchanged, so the merge writes it to the global `projects/` directory. The session preview/verify only read `projects/<sessionId>/`, so the page is invisible to this session's preview — and the next session building a shop overwrites the same global file. The `sessionTargetFile` comment (`:816-822`) states the rule the code violates: coder files "belong under `projects/<sessionId>/` — the only place the preview/verify read". A shop build (pages listed at `websiteDeployer.ts:383`) hits this on every page except `index.html` (which is rescued only by the preview redeploy path, `:1101-1110`, not by the file being in the right place).
- **User-visible impact:** multi-page sites show missing pages in Live Preview (or another session's pages); two users' shops silently overwrite each other's `products.html`/`cart.html`/etc. on disk.
- **Fix:** make the two halves agree — either `normalizePlanFile` must NOT prefix bare HTML with `projects/` (leave it bare and let `sessionTargetFile` place it under `projects/<session>/`), or `sessionTargetFile` must re-root a bare `projects/<file>` (no session segment) into `projects/<sessionId>/<file>`. Add a test: plan with bare `products.html` → merged file lands under `projects/<session>/products.html`, never under global `projects/`.
- **Regression?** Not proven. The placement fix (`6d305fb`, per the brief) added the session mapping but did not touch the splitter's prefix; this reads as an incomplete fix, not a reverted one.

## High

### H1 — Bare non-HTML shared files are silently dropped from the plan (`shop.js`, `shop.css`, `blog.js`, `posts.json`, …)
- **Location:** `server/agent/parallelBuild.ts:166` (`normalizePlanFile` reject-all) and `:200` (fallback regex).
- **What breaks:** anything that is not `projects/...` or `src/...` and not a bare `*.html` returns `null` — so `shop.js`, `shop.css`, `blog.js`, `blog.css`, `business.js`, `gallery.js`, `posts.json` are dropped from PARTS lines, and the fallback regex (`:200`) only ever matches `projects/`- or `src/`-prefixed paths, so it cannot rescue them either. Yet the system prompt the planner works from **requires** these files: shop mode lists "Shared shop.js (cart + config + orders) and shop.css — every page links them with `./shop.js` and `./shop.css`" (`websiteDeployer.ts:383`); blog/business/media modes have the same shared-file shape. The drop is silent — the part still runs with its remaining files and reports success.
- **User-visible impact:** a parallel-built shop's pages link `./shop.js`, which no coder ever wrote; cart/config is dead until the main agent or verify notices and writes it serially. Parallelism silently degrades to a partial build.
- **Fix:** in `normalizePlanFile`, route bare `*.js`/`*.css`/`*.json` (and other site-asset extensions) the same way as bare HTML — keep them as session-relative files for `sessionTargetFile` to place — instead of returning `null`. Mirror the same set in the fallback regex at `:200`.
- **Regression?** No evidence; the narrow `projects/|src/` allow-list predates the shop/blog multi-file modes in the file's own comments.

### H2 — Fixed 8000-token cap + unbounded files-per-part = deterministic truncation the retry cannot recover
- **Location:** `server/agent/parallelBuild.ts:65` (`PARALLEL_CODER_MAX_TOKENS = 8000`, flat for every part), `:230-233` and `:1162-1165` (extra parts folded into the last part), `:1019` (retry uses the same cap).
- **What breaks:** the cap never scales with part size. `splitPlanIntoParts` folds **all** parts past `maxParts` into the last part, and `tryRunParallelBuild` folds **all** parts past the key count into the last kept part — so one coder can be handed 5–8 files (a whole 6-page shop + `shop.js` + `shop.css`) and asked to emit them in 8000 output tokens. A single production HTML page is typically 2–4k tokens; the part truncates mid-file, the unclosed block is discarded (`:554-563`), and the part writes only its first file(s) — which also means **no retry** (it wrote something). When it writes nothing, the retry repeats the identical cap on the cheaper chain, so a truncation failure deterministically truncates again.
- **User-visible impact:** large builds silently fall back to slow serial writing by the main agent after burning a full coding-chain call plus a full cheap-chain retry; the user sees a slower build and extra token usage for no benefit.
- **Fix:** scale the cap per part (e.g. `min(8000 * ceil(files / 2), <chain max>)` or a per-file token budget), and/or cap files-per-part in `splitPlanIntoParts`/`tryRunParallelBuild` by splitting oversized parts instead of folding them into one. Make the retry scope-aware: on a `truncated` diagnosis, retry asking for the missing files only (or one file), not the whole part at the same cap.
- **Regression?** No — the cap and the folding are long-standing in this file; the retry (043f127) inherited the cap rather than reintroducing a bug.

### H3 — PARTS list parsing corrupts or drops files on ordinary planner prose (trailing period, `and`, parenthetical)
- **Location:** `server/agent/parallelBuild.ts:189-192` (PARTS line regex + `split(',')` + `normalizePlanFile`).
- **What breaks:** the file list is split on commas only, with no trailing-punctuation stripping and no intra-part dedupe. (a) A planner ending its sentence with a period — `1. Pages — files: index.html, products.html.` — yields token `products.html.`, which `normalizePlanFile` drops (`endsWith('.html')` is false, no `projects/` prefix → `null`), so the last file of the part silently vanishes. (b) With a full path the same period produces a phantom allowed file `projects/products.html.` that a coder is asked to write and `write_to_file` creates verbatim — the real `products.html` never exists. (c) `files: a.html and b.html` (no comma) becomes one token `a.html and b.html`, which passes the `.html` suffix check and becomes allowed file `projects/a.html and b.html` — nonsense the coder cannot satisfy. (d) A trailing parenthetical — `files: index.html (home)` — drops the file. (e) `files: a.html, a.html` is never deduped inside a part, so the merge's `writtenSet` skip (`:853`) inflates the "wrote X/Y" count.
- **User-visible impact:** pages silently missing from the build (dropped file) or a garbage dot-suffixed file on disk, from a plan that reads perfectly naturally.
- **Fix:** strip trailing sentence punctuation (`.`, `;`, `)`) from each token before normalising; split on commas **and** the word `and`/semicolons; dedupe within each part (not just across parts); reject tokens containing whitespace after normalisation instead of admitting them as filenames.
- **Regression?** No evidence of a prior fix for this; the parser tolerance work (043f127) was on the coder-output side, not the plan-input side.

### H4 — Aider "create this file" is structurally impossible, and Aider paths are exact-match while whole-file paths are tolerant
- **Location:** `server/agent/parallelBuild.ts:855-871` (`mergePart` Aider branch) vs `server/agent/aiderEditFormat.ts` (`AIDER_EDIT_FORMAT_INSTRUCTIONS`, `parseAiderEdits`, `applyAiderEdits`).
- **What breaks:** (a) the Aider instructions appended to the coder prompt promise "Empty SEARCH with a full file body creates a NEW file", and `applyAiderEdits` supports it (empty SEARCH + empty base → created). But `mergePart` **always reads the file first** via `view_file`; a new file does not exist, the view throws / `stripViewFileLineNumbers` returns `null`, the catch sets `content = undefined`, and the file is marked failed. The documented create path can never succeed. (b) `parseAiderEdits` filters edits against the allow-list with exact string match (`normFile` = trim + strip leading slashes only), and `mergePart` looks them up with only a leading-slash strip (`:856`) — no case folding, no `./` strip, no backslash conversion. A coder writing `./src/components/X.tsx`, `Src/Components/X.tsx`, or `src\components\X.tsx` as the Aider path has the edit silently dropped, even though the whole-file parser (`resolveAllowedPath`, `:446-454`) would have resolved all three spellings to the allowed file.
- **User-visible impact:** a coder that follows the prompt's Aider instructions for a new file, or spells an Aider path slightly differently, always fails that file; the retry (same prompt) repeats the failure and the main agent must finish it.
- **Fix:** in `mergePart`, treat a `view_file` miss as `baseContent = ''` when the edit's SEARCH is empty (create path), and only fail the file when SEARCH is non-empty and the file is unreadable. Route Aider edit paths through `resolveAllowedPath` (case-insensitive + basename fallback) both in `parseAiderEdits`'s allow-list check and in the `mergePart` lookup.
- **Regression?** No — the Aider path was added with the tolerant-parser work and the read-first structure was there from the start.

## Medium

### M1 — Retry re-runs deterministically-denied writes, and its prompt contradicts the system prompt on fences
- **Location:** `server/agent/parallelBuild.ts:987-988` (retry gate is "wrote nothing", any cause), `:396-397` (`coderRetryPrompt`), `:359-366` (`CODER_SYSTEM`).
- **What breaks:** the retry does not distinguish parse failure (worth retrying) from write failure (not worth retrying): a part whose files were all write-denied (e.g. S18 denial, protected path) is re-run on the cheap chain and re-attempts the identical writes. Separately, the retry prompt orders "Output ONLY the file blocks in this exact format — no markdown fences, no prose, no explanation", while the system prompt still in force explicitly permits fences as a fallback (`:366`: "If you cannot use that format, put each file in its own markdown code fence…"). The model gets contradictory instructions; the parser would have accepted fences either way.
- **User-visible impact:** a wasted full LLM call (plus tokens) on every write-denied part, and a weaker retry prompt for the cheap-chain models that most need the fence fallback.
- **Fix:** skip the retry (or retry only the parse) when `mergePart` returned a `writeError` — surface the denial to the main agent immediately instead. Align the retry prompt with the system prompt (allow fences; restate the format without banning the fallback the parser supports).
- **Regression?** No.

### M2 — `resolveByProseBasename` can mis-assign a fence to the wrong file on generic basenames
- **Location:** `server/agent/parallelBuild.ts:506-510`.
- **What breaks:** the prose signal matches on bare words: any line above a fence containing the word `index`, `app`, `main`, or `style` hits a missing file with that basename when exactly one such file is missing. "Here is the index of all pages:" above a CSS fence assigns that fence to `index.html`/`index.css`. The guard (`hits.length === 1`) does not help when the part has only one `index.*` file — the common case.
- **User-visible impact:** wrong content written to the wrong file (e.g. CSS into `index.html`), producing a broken page that verify must catch downstream.
- **Fix:** require the prose line to look like a file attribution (`File:`, a path, a heading, or the basename adjacent to "component/file/page"), not any sentence containing the word; or drop the prose-basename signal when the basename is in a generic set (`index`, `app`, `main`, `style`, `utils`).
- **Regression?** No.

### M3 — `failureReason` is lossy and sometimes dishonest (the text the user sees in the enforced-fallback error)
- **Location:** `server/agent/parallelBuild.ts:868-871`, `:888-891`, `:1055-1061`, `:1080-1092`.
- **What breaks:** (a) the Aider catch covers both the `view_file` read **and** `applyAiderEdits`, but always reports `cannot read <f> for Aider edits` — a SEARCH-text-miss/ambiguity (the common Aider failure) is misreported as a read failure. (b) Only the **first** file's error is kept (`if (!writeError)` at `:870`, `:888`, `:906`), so a part failing 4 files for 4 reasons reports one. (c) A failed retry **overwrites** the first attempt's `failureReason` and `model` (`:1083`, `:1090`); a rejected retry pairs `failureReason: "retry failed: …"` with `rawPreview` sliced from the **first** attempt's text (`:1060`) — reason and preview describe different attempts. (d) `estimated: prev.estimated && !v.usage` (`:1088`) labels a sum of estimated + provider-reported tokens as exact whenever the retry reported usage.
- **User-visible impact:** the diagnosability the `failureReason`/`rawPreview` fields exist for is undermined — the chat UI can show the wrong cause and a stale output sample for a failed part.
- **Fix:** distinguish read vs apply errors in the Aider catch (surface `applyAiderEdits`' own message); keep a per-file reason (or join distinct reasons); on retry failure preserve the first attempt's reason alongside the retry's; slice `rawPreview` from the retry's text, or empty when the retry call itself failed; set `estimated` true if **either** attempt was estimated.
- **Regression?** No — this is the original 043f127 diagnosis plumbing, lossy from the start.

### M4 — The planner's PARTS: contract is unverified from this slice (no spec in `websiteDeployer.ts`)
- **Location:** `server/agent/parallelBuild.ts:180-194` (expects `PARTS:` + `N. Title — files: …`) vs `server/agent/websiteDeployer.ts` (whole file, 1214 lines — contains no `PARTS:` or `FILE OPERATIONS` spec).
- **What breaks:** the splitter's structured path depends on the planner emitting exactly `N. Title — files: a, b` (dash/em-dash + literal `files:`). No file in this slice states that format, so whether the `omo_coordinate` planner prompt emits it — or emits `1) Title: files: …`, `Files:` on its own line, or a bullet list — is **unverified**. Any drift silently drops the structured path: lines that do not match `:189` are skipped, `parts.length < 2` triggers the fallback, and the build proceeds with contiguous mention-order chunks (M5) with no warning that the planner's grouping was ignored.
- **User-visible impact:** silently worse splits (unrelated files grouped, shared files separated from their pages) whenever the planner's wording drifts.
- **Fix:** put the PARTS: format in the planner prompt itself (out of slice — needs the `omo_coordinate` prompt owner), and/or make the splitter accept the obvious variants (`:` instead of the dash, `files` on the next line, bullet markers) and log when the structured section was present but yielded <2 parts.
- **Could not verify:** the actual planner prompt text (outside this slice).

### M5 — Fallback chunking groups files by mention order, with no dependency or interface awareness
- **Location:** `server/agent/parallelBuild.ts:197-214`.
- **What breaks:** when the PARTS: section is absent or yields <2 parts, files are chunked contiguously in plan-mention order (`perPart = ceil(found / maxParts)`). A page and its shared `shop.js`/`shop.css` can land in different parts, and no part receives a cross-part interface contract — each coder only gets the shared architecture text (truncated, see M6-adjacent note at `:1168`) and its own file list. The fallback regex also only matches `html|css|js|ts|tsx|json` under `projects/`/`src/`, missing `.svg`, `.xml`, `.webmanifest`, `.md`, and every bare name.
- **User-visible impact:** interface mismatches between parts (page calls a `SHOP_CONFIG` shape the `shop.js` coder did not write) that only verify/reviewer catch, plus files silently excluded from parallelisation.
- **Fix:** group fallback chunks by cohesion (same directory / shared-asset affinity: keep `*.html` pages with their `*.js`/`*.css` in one part, or put all shared assets in one part and state the exports in the architecture text); widen the regex's extension set to match the site-asset set used elsewhere.
- **Regression?** No.

### M6 — Architecture passed to coders is truncated to 3000 chars with no per-part contract
- **Location:** `server/agent/parallelBuild.ts:1168` (`opts.architecture || opts.planText.slice(0, 3000)`), `:373-387` (`coderUserPrompt`).
- **What breaks:** when no explicit architecture is supplied, coders receive the **first** 3000 characters of the plan — typically the introduction, cut off before design tokens, file specs, or the PARTS section itself. The prompt gives each coder its title + file list but no interface contract with the other parts (what the shared JS must export, what IDs/classes pages depend on). The system prompt's "follow the shared design in the architecture spec so your files match the other parts" (`:365`) therefore rests on text the coder may never have received.
- **User-visible impact:** cross-part mismatches (M5) and style drift between parts, caught only by verify/reviewer.
- **Fix:** pass the plan's design/architecture section (not a blind 3000-char prefix), and append a one-line per-file contract (e.g. "shop.js must export SHOP_CONFIG and cart helpers used by pages") when the plan states one.
- **Regression?** No.

### M7 — `normalizePlanFile` is stricter than `normalizeCoderPath` on case and backslashes
- **Location:** `server/agent/parallelBuild.ts:158-168` vs `:434-439`.
- **What breaks:** the coder-side normaliser converts backslashes, strips `./`, and the resolver matches case-insensitively — but the plan-side normaliser does none of that: `projects\index.html`, `Projects/Index.HTML`, or `SRC/App.tsx` from the planner are dropped (`null`) instead of resolved. The two functions normalise the same concept with different rules, so a path the merger would happily accept from a coder is rejected from the planner.
- **User-visible impact:** files silently dropped from the split (→ serial fallback or a part missing a file) on planner output that differs only in case or separators.
- **Fix:** share one normaliser: apply `normalizeCoderPath` (backslash → `/`, `./` strip) plus case-insensitive `projects/`/`src/` prefix matching inside `normalizePlanFile`.
- **Regression?** No.

### M8 — `indexContent` regex over-matches: a non-entry `index.html` is deployed as the preview entry point
- **Location:** `server/agent/parallelBuild.ts:898` (`/(^|\/)index\.html$/.test(f)`), `:1101-1110` (redeploy).
- **What breaks:** any file ending in `/index.html` — `src/index.html`, `projects/docs/index.html` — sets `indexContent`, and the preview redeploy then writes **that** content as the session's `index.html` via `deployHtmlFile(restoreContent, sessionId)` (default filename). Only the session entry file should ever supply the preview.
- **User-visible impact:** Live Preview shows the wrong page's content (e.g. a nested index) as the site's entry point after a parallel build.
- **Fix:** test the exact session target instead of a suffix: `f === 'index.html' || f === 'projects/<session>/index.html'` (i.e. the file whose `sessionTargetFile` is the session index).
- **Regression?** No.

### M9 — Two spellings of one file map to the same disk target and are not deduped (silent overwrite across parts)
- **Location:** `server/agent/parallelBuild.ts:219-228` (dedupe is on normalised strings) + `:824-827` (`sessionTargetFile`).
- **What breaks:** `src/index.css` and `projects/<session>/src/index.css` are different strings, so both survive dedupe as separate parts — but `sessionTargetFile` maps both to `projects/<session>/src/index.css`. The merge writes both, second overwrites first; `writtenSet` (keyed by the plan string) never notices, and `writtenFiles` lists the target twice. Same for `index.html` vs `projects/<session>/index.html`.
- **User-visible impact:** one part's file silently overwrites another's; the surviving content depends on part order, with no warning.
- **Fix:** dedupe on the **session target path** (`sessionTargetFile(f)`), not the plan string — in `splitPlanIntoParts` (session id is not known there; at minimum canonicalise `projects/<session>/…` vs bare forms in `tryRunParallelBuild` after the session is known) or in `mergePart` by tracking `writtenSet` on target paths.
- **Regression?** No — introduced with the session-target mapping itself (6d305fb area), but not a reversion of an earlier fix.

## Low

### L1 — A legitimately empty file can never be written by a coder
- **Location:** `server/agent/parallelBuild.ts:528-529` (`set()` drops empty bodies).
- **What breaks:** an empty block "is not a written file", so an intentionally empty file (empty CSS/JS placeholder) always lands in `failedSet`, gets retried, and falls to the main agent.
- **Fix:** allow an explicit empty-file signal (e.g. a block whose body is empty but whose header parsed) to count as written when the part lists the file — or document that coders must put at least a comment in every file.
- **Regression?** No.

### L2 — Pass-2 preceding-line lookup reads only the single nearest non-empty line
- **Location:** `server/agent/parallelBuild.ts:587-595`, `:599-600`.
- **What breaks:** a `File: x` attribution two lines above a fence (blank line + prose in between) is missed; the bold-strip only handles `**` at the very start/end, so `File: **src/x.tsx**` is rescued only by the filename-token fallback. A fence whose path is given as a heading two lines up falls through to the weaker exported-name/prose signals.
- **Fix:** scan back up to ~3 non-empty lines for a path-like line instead of only the nearest one.
- **Regression?** No.

### L3 — `resolveByExportedName` misses common component shapes
- **Location:** `server/agent/parallelBuild.ts:487-492`.
- **What breaks:** only `export default function/class X`, `export default X`, `export function/const X`, and `const X = (...) => / function` are recognised. Missed: plain `function X()` (non-exported), `const X = e => …` (single-param arrow without parens), `class X extends …` without `export default`, and function declarations inside the file that is not the first match. Also the first pattern that matches wins even if it names an already-written file, instead of trying later patterns.
- **Fix:** add the missing shapes; continue through patterns when the matched name belongs to an already-written file.
- **Regression?** No.

### L4 — Fenced blocks need a closing fence and a newline after the info string; nested fences split early
- **Location:** `server/agent/parallelBuild.ts:570` (`/```([^\n`]*)\n([\s\S]*?)```/g`).
- **What breaks:** a truncated final fence (output cut off mid-file) is invisible to passes 2–3, so a file that is 95% present is treated as absent; a file whose own content contains ```` ``` ```` (a `.md` file, a JS template literal with a fenced example) terminates the match early and the remainder is lost or mis-assigned.
- **Fix:** accept an unclosed final fence as a (truncated) candidate and let the truncation diagnosis, not silence, describe it; consider fence length (```` ```` ````) matching for nested fences.
- **Regression?** No.

### L5 — `stripFenceLines` strips only one fence line, only at the very top/bottom
- **Location:** `server/agent/parallelBuild.ts:459-466`.
- **What breaks:** a body with a leading prose line and then a fence, or a trailing fence followed by trailing prose, keeps the fence markers in the written file.
- **Fix:** strip fence lines wherever they appear as the first/last non-empty line, not only at absolute positions.
- **Regression?** No.

### L6 — Stale-index preview fallback + hardcoded retry duration
- **Location:** `server/agent/parallelBuild.ts:1101-1110`, `:1068`.
- **What breaks:** when no part wrote `index.html` — including when the index part **failed** — the preview silently re-deploys the previous session's `index.html`, so the preview can show the old site while the result reports failed files. Separately, a rejected retry reports `durationSec: 0.1` hardcoded, not the real elapsed time.
- **Fix:** only redeploy the previous index when no part **owned** `index.html` at all; when the owning part failed, leave the preview unset (or mark it stale). Record the real retry duration.
- **Regression?** No.

### L7 — `package.json` is not in `PROTECTED_FILES`
- **Location:** `server/agent/parallelBuild.ts:155-156` vs `websiteDeployer.ts` routing-matrix text (package.json "protected for everyone").
- **What breaks:** a plan listing `projects/package.json` passes normalisation and a coder could write it — into the session dir, not the repo root, so impact is low; but it contradicts the stated protection and the sibling rule for `server.ts`/`vite.config.ts`/`tsconfig.json`.
- **Fix:** add `package.json` (and `package-lock.json`) to the protected set, or document that session-dir copies are harmless.
- **Regression?** No.

### L8 — First duplicate file block wins, so a stub can beat the full version
- **Location:** `server/agent/parallelBuild.ts:530-531` (`set()` returns false if the file is already set).
- **What breaks:** if a coder emits the same file twice (e.g. a short version, then the complete one), the first block wins and the complete version is silently discarded; the merge also counts intra-part duplicates as written (see "wrote nothing" note above).
- **Fix:** let a later non-empty block replace an earlier one when it is longer, or at least dedupe file lists inside each part at split time.
- **Regression?** No.

## Could not verify (no code run, out-of-slice, or both)

- **Planner output format:** whether `omo_coordinate` actually emits the `PARTS: / N. Title — files: …` shape `splitPlanIntoParts` requires — the planner prompt is outside this slice and `websiteDeployer.ts` contains no such spec (M4).
- **Main-loop concurrency:** whether the main agent loop can issue file writes while `runParallelCoders` is running (hook site in `geminiService.ts`, outside this slice). Inside this file there is no write race.
- **`write_to_file` `cleanPath`:** whether the returned `cleanPath` (`:896`) can differ from the requested `TargetFile` — if it re-roots paths, `writtenFiles` (and downstream `modifiedFiles`/verify) may name a different path than the file actually written.
- **`maxTokens` semantics:** whether `chatOnce` treats `maxTokens` as a completion cap — inferred from the name and the "Per-worker output cap" comment (`:64-65`); the `llmClient` implementation is outside this slice.
- **Whether `failureReason`/`rawPreview` reach the chat UI:** the enforced-fallback error consumer is outside this slice, so the user-visible effect of M3 is as documented in the field comments, not proven end-to-end.
- **Merge provenance:** which of `043f127` / `5061437` / `723aa3d` / `6d305fb` introduced each behaviour — git was forbidden in this checkout, so no finding above is claimed as a regression of a specific merge; none matches a 4x-audit fix returning.
