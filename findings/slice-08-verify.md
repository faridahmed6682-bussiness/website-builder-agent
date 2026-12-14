> **HISTORICAL (2026-12-02 audit)** — most findings here are long fixed; do not read as current truth. Current audit state lives in the pass reports.

# Slice 08 — Verify pipeline (read-only audit)

**Summary (3 lines):**
- Files read: `server/agent/geminiService.ts` (verify_live_preview executor, `checkPreviewPage`, `checkSeoOfHtml`, `checkA11yOfHtml`, `checkPerfOfHtml`, `scanForPlaceholderMarkers`, `selfFetchHeaders`/`fetchPreviewUrl`/`verifyPreviewTargetRefusal`), `server/agent/apiOrchestrator.ts` (`verifyBuiltSite`, `runVisualQA`, both agent loops' verify/repair hooks, `MAX_REPAIR_ROUNDS`, `TurnCheckpoint`), `server/agent/vision.ts` (`visualQACheck`).
- Findings: **Critical 0, High 4, Medium 8, Low 6** (18 total).
- No regressions found against the 4x final-audit fixes checkable from these files (R3 F-02, H47, H48, S20-M1, R4 F5 all present and intact — see "Verified present"). Line numbers are from `muse.read` offsets in this checkout; `≈` means ±5 lines.

---

## High

### H1 — Static-only verify passes an empty / JS-rendered shell as a working site
- **Location:** `server/agent/geminiService.ts:≈3330` (`checkPreviewPage`), `≈3486` (`ok` computation)
- **What breaks:** `checkPreviewPage` fetches the HTML over HTTP and never executes JavaScript, and `ok` has no visible-content condition: `pageRes.ok && hasDocStructure && !isBuiltInReadyPage && syntaxErrors.length === 0 && jsSyntaxErrors.length === 0 && brokenAssets.length === 0 && placeholderMarkers.length === 0 && a11yIssues.length === 0`. A client-rendered app whose `index.html` is an empty shell (`<html lang="en"><body><div id="root"></div><script src="app.js">`) passes every term — the one check that would catch it (SEO: 0 `<h1>`, missing title/meta) is report-only in single-page mode (see M8). The only runtime backstop is visual QA, which is fail-soft and above-the-fold-only (see H4/M7). User-visible impact: the user is told the site is ready and the preview shows a blank page.
- **Fix:** add a visible-text condition to `ok` in every mode: strip `<script>`/`<style>`/comments, strip tags, and require e.g. ≥ 20 chars of visible text (or ≥ 1 heading/paragraph with text). A genuinely empty `<body>` must fail verification.

### H2 — Repair-round cap (max 2) resets on every key rotation; it is per-attempt, not per-turn
- **Location:** `server/agent/apiOrchestrator.ts:≈760` (`const MAX_REPAIR_ROUNDS = 2`), `≈2630` (`TurnCheckpoint` — has `roundsCompleted`, `didMutateFiles`, `verificationDone` is **not** carried, and `repairRounds` is **not** carried), both loops declare loop-local `let repairRounds = 0`
- **What breaks:** each key attempt invokes `streamOpenAICompatible` / `runGeminiAgentLoop` fresh, so a turn that spends 2 repair rounds, then hits a 429 and rotates to the next key, gets a brand-new budget of 2 repair rounds (and re-verifies from scratch, since `verificationDone` is also loop-local). The "max 2" guarantee the repair prompts quote (`repair round ${repairRounds}/${MAX_REPAIR_ROUNDS}`) is therefore per-attempt, not per-turn; a turn can burn 4+ repair rounds and their model calls. Within a single loop invocation the cap *is* enforced (both verify hooks and both `verifyFinalToolRound` guards check `repairRounds >= MAX_REPAIR_ROUNDS`).
- **Fix:** add `repairRounds: number` (and `verificationDone: boolean`) to `TurnCheckpoint`, initialise each loop from the checkpoint, and write back on every increment so a resumed attempt inherits the spent budget.

### H3 — Asset check trusts a bare HTTP 200 and never validates content-type, so a 200 HTML fallback for a missing asset passes
- **Location:** `server/agent/geminiService.ts:≈3400–3470` (asset loop in `checkPreviewPage`)
- **What breaks:** for each local `src`/`href` asset the code records `aRes.ok` and byte size only. If the static server answers a missing `/images/hero.png` or `/fonts/x.woff2` with a 200 HTML page (SPA fallback / error page), the asset is counted as good — no `content-type` vs extension check exists anywhere in the loop. (Whether this server actually falls back that way was **not** verified — `server.ts` is outside this slice — but the code proves the check is blind to it either way.) User-visible impact: a site with broken/missing images or fonts verifies as OK and ships that way.
- **Fix:** treat a content-type/extension mismatch as a broken asset: image extensions must return `image/*`, `.js` must return a JavaScript type, `.css` must return `text/css`. (The `.js` path already reads the body, so a 200 HTML fallback there *does* fail the esbuild parse — the hole is images, fonts, CSS, and other non-JS assets.)

### H4 — Visual-QA verdict parsing is prefix-fragile, and QA only ever sees the top of the page
- **Location:** `server/agent/vision.ts:≈160` (`if (/^PASS\b/i.test(raw)) return { passed: true, ... }`), `server/agent/apiOrchestrator.ts:≈2710` (`runVisualQA` — one `getScreenshot` per viewport, no scrolling)
- **What breaks (two directions):** (a) Any reply not starting with exactly `PASS` is a failure — a model that writes `PASSED` (no word boundary after `PASS`) or `No defects found` is treated as `ISSUES:`, burning a repair round on a clean site. (b) A reply starting `PASS, but the footer text is clipped` is treated as a full pass and the caveat is discarded (`findings: ''`) — a qualified pass rubber-stamps a real defect. (c) Each viewport gets exactly one screenshot, so everything below the fold is never QA'd at all — a broken lower section, footer overlap, or cut-off pricing table is invisible to visual QA.
- **Fix:** parse more tolerantly — accept `/^(pass(ed)?|no (issues|defects|problems))\b/i` as a pass, and treat any substantive text after a `PASS` prefix as findings (fail the pass if the remainder names a defect). Capture below-fold content too (full-page screenshot, or 2–3 scrolled segments per viewport) or state the above-fold-only limit in the brief.

---

## Medium

### M1 — Placeholder scan covers only 7 markers and misses the common fake-content shapes; it also false-positives on invisible comments
- **Location:** `server/agent/geminiService.ts:≈2940` (`scanForPlaceholderMarkers`)
- **What breaks:** the list is `TODO, FIXME, XXX, lorem ipsum, dummy text, dummy data, placeholder text` only. It misses `TBD`, `sample text/data`, `example text`, `mock data`, `fake`, `demo content`, `your text here` / `add your …`, fake contact data (`John Doe`, `123 Main St`, `555-…`), `$0.00` / `0.00` prices, and rendered `undefined` / `NaN` / `[object Object]`. It also scans only the fetched HTML: placeholders inside external `.js` files or rendered client-side by JS are never seen (compounds H1). False positives: an invisible `<!-- TODO: … -->` comment in the built HTML fails the build even though no user ever sees it, and a legit `TODO LIST` heading on a todo app trips `\bTODO\b`.
- **Fix:** extend the marker list (TBD, sample/mock/example, "your text here", "add your", rendered `undefined`/`NaN`/`[object Object]` as visible text), strip HTML comments before scanning, and run the same scan over fetched local `.js` bodies (already downloaded for the syntax check).

### M2 — Accessibility: `<img>` alt is never checked by the a11y check, and the contrast check is effectively dead on real (Tailwind) builds
- **Location:** `server/agent/geminiService.ts:≈3150` (`checkA11yOfHtml` — no `img` handling at all), `≈3030–3120` (`parseCssColor` / `findDeclaredBodyColor`)
- **What breaks:** alt text lives only in `checkSeoOfHtml`, which is report-only in single-page mode — so a single-page build with 20 images missing `alt` passes verification outright. Contrast only runs when *both* body colours are declared via inline `<body style>`, a `<style> body{}` rule, or legacy `text=`/`bgcolor=` attributes; Tailwind-class colours, CSS variables, `hsl()`, 8-digit hex, and any per-element colour are unparseable and skipped, and `rgba()` alpha is ignored (a semi-transparent foreground is scored as opaque). On a normal Tailwind build the contrast check never fires, so low-contrast text ships unverified.
- **Fix:** move the `<img>`-without-`alt` check into `checkA11yOfHtml` (fail-closed, like the other a11y checks). For contrast, at minimum check inline `style="color/…"` declarations on *all* elements, not just `body`; keep skipping unparseable colours, but record that contrast was skipped so the brief says so instead of implying it passed.

### M3 — SEO check gaps: empty `og:title` passes, `<h1>` counting sees comments/scripts, title regexes disagree
- **Location:** `server/agent/geminiService.ts:≈3002` (`checkSeoOfHtml`), `≈3360` (`checkPreviewPage` title regex `/<title>([\s\S]*?)<\/title>/i`)
- **What breaks:** `og:title` is presence-only — `<meta property="og:title" content="">` passes. The `<h1>` count regex `/<h1[\s>]/gi` counts `<h1>` inside HTML comments, `<script>` strings, and `<template>` blocks, so a commented-out heading can fail a multi-page build (where SEO fails the page) or a real second `<h1>` can hide. And `checkPreviewPage`'s title regex requires a bare `<title>` tag while `checkSeoOfHtml` allows attributes, so a page with `<title lang="en">…</title>` reports `title: ''` in the result while SEO says the title is fine.
- **Fix:** require non-empty `og:title` content; strip comments/`<script>` contents before counting `<h1>`; use one shared title regex (attribute-tolerant) in both places.

### M4 — Multi-page coverage: nested pages never checked, 10-page cap silently drops the rest
- **Location:** `server/agent/geminiService.ts:≈4795` (sibling discovery — `dirMatch` requires exactly `/projects/<id>/<file>.html`, `.slice(0, 10)`), `server/agent/apiOrchestrator.ts:≈2770` (`verifyBuiltSite` multi-page detection counts only top-level `.html` files)
- **What breaks:** pages in subfolders (`projects/<id>/pages/about.html`) are never counted as multi-page and never discovered, so a shop whose sub-pages live in folders is verified in single-page mode (SEO/perf never fail). For flat sites with 11+ pages, pages past the first 10 sorted siblings are silently unchecked while the brief still reports the site verified. User-visible impact: a broken sub-page ships as "verified".
- **Fix:** walk the session directory recursively for `.html` files, iterate past the cap (or raise it and report `checked N of M pages`, listing the unchecked ones in the brief).

### M5 — Verify has no session-ownership check: any pairing can verify (and enumerate) another pairing's preview pages
- **Location:** `server/agent/geminiService.ts:≈2890` (`verifyPreviewTargetRefusal` — enforces only the `/projects/` prefix and own-origin/loopback), `≈4745` (`verify_live_preview` executor), `≈4795` (sibling discovery derives the session dir from the target path)
- **What breaks:** nothing ties the target to `execCtx.sessionId` or the caller's pairing. A model (or a second pairing's turn) can pass `targetUrl: /projects/<victim-session>/index.html` with `checkAllPages: true` and receive the victim's page titles, statuses, and per-page issue lists in the result. The returned fields are structured (not the body), so this is a blind-oracle / enumeration leak, not a content dump — but it is a cross-pairing read the S18 ownership wave otherwise closes everywhere else.
- **Fix:** in the `verify_live_preview` executor, refuse a target whose session segment differs from `execCtx.sessionId` (when a session id is present); same for sibling discovery.

### M6 — A reviewer-triggered repair round is never re-verified in-loop, and a no-write "fix" ships with no warning at all
- **Location:** `server/agent/apiOrchestrator.ts` OpenAI loop `≈3960–4040`, Gemini loop `≈4560–4600` (reviewer branch increments `repairRounds`, then `continue`s); post-loop final check `≈4060` / `≈4660` runs only `if (didMutateFiles && !verificationDone)`
- **What breaks:** the verify+reviewer block is gated on `repairRounds < MAX_REPAIR_ROUNDS`; after a reviewer rejection increments `repairRounds` to 2, the hook is skipped on the next text round, so the repaired files get no in-loop re-verification. The post-loop final check only rescues this when the repair actually wrote files (`verificationDone` is reset to `false` by a write). If the model "fixes" the reviewer findings with no file write — or just replies — `verificationDone` stays `true`, no final check runs, and no `⚠️` note is appended: the turn delivers as if the reviewer findings were fixed, with zero evidence.
- **Fix:** when a reviewer repair round is queued, force one post-loop `verifyBuiltSite` regardless of `verificationDone`/writes, and append the failing note when it still fails.

### M7 — Visual QA degrades silently: a failed desktop screenshot skips mobile too, and a skipped QA still reports the build OK
- **Location:** `server/agent/apiOrchestrator.ts:≈2710–2760` (`runVisualQA`)
- **What breaks:** if the desktop `onePass` returns `null` (empty/oversize shot, vision throw), `runVisualQA` returns `skipped` immediately and the mobile 360px pass never runs; a mobile-pass failure is caught and swallowed (`mobile = null`, desktop stands). `verifyBuiltSite` then returns `ok: true` with only `— visual QA skipped: <reason>` in a brief that feeds the model, not the user — nothing in the user-facing reply says visual QA never ran. User-visible impact: a mobile-only overflow ships with the site reported as fully verified.
- **Fix:** run the mobile pass independently of the desktop pass (don't early-return before trying it), retry a failed pass once, and surface `visual QA skipped: <reason>` in the turn's reply text / note, not only in the model brief.

### M8 — In single-page mode, SEO and performance failures vanish: the success brief never mentions them
- **Location:** `server/agent/geminiService.ts:≈4780` (executor: `ok = main.ok && (!shouldCheckAllPages || (seoIssues.length === 0 && perfIssues.length === 0))`), `server/agent/apiOrchestrator.ts:≈2770` (`verifyBuiltSite` success branch returns only byte totals)
- **What breaks:** `checkAllPages` defaults to `false` and is only enabled when the session holds > 1 top-level `.html` file, so for the common single-page build `seoIssues`/`perfIssues` are computed and then discarded — the success brief carries page-weight numbers but not the issue text. A page with no `<title>`/meta description, or 3 MB of local assets, is reported as `Preview OK`. (This is by design per the code comments — "single-page behaviour is unchanged" — but the design means the checks exist and their results go nowhere on the success path.)
- **Fix:** include the SEO/perf issue lists in the success brief as advisory text (or fail single-page builds on missing `<title>`/meta description, which are cheap to fix and high-value).

---

## Low

### L1 — `htmlBytes` is a character count, not bytes, so the brief mislabels size on non-ASCII pages
- **Location:** `server/agent/geminiService.ts:≈3495` (`htmlBytes: html.length`) vs `checkPerfOfHtml` which correctly uses `Buffer.byteLength(text, 'utf-8')`
- **What breaks:** for Bengali/emoji-heavy pages the reported "N bytes" understates the real size; only cosmetic, but the number is quoted to the user/model as bytes.
- **Fix:** `htmlBytes: Buffer.byteLength(html, 'utf-8')`.

### L2 — Visual-QA findings are truncated to 1200 chars, mid-bullet
- **Location:** `server/agent/apiOrchestrator.ts:≈2755` (`findings.join('\n').slice(0, 1200)`)
- **What breaks:** a long findings list is cut mid-bullet, so the repair round gets a half-instruction for the last defect.
- **Fix:** raise the cap and truncate at a bullet boundary.

### L3 — "Live Canvas Ready" detection is a single substring match
- **Location:** `server/agent/geminiService.ts:≈3370` (`html.includes('nexus-built-in-ready-page')`)
- **What breaks:** brittle in both directions — renaming the marker on the server side silently disables the check (nothing fails loudly), and a real build that happens to contain the string (e.g. copied from docs) false-positives as the placeholder. The surrounding handling is otherwise correct (fails `ok`, explicit problem line in `verifyBuiltSite`, per-page flagging for siblings).
- **Fix:** match a distinctive marker (e.g. a `data-built-in-ready` attribute on a known element) and add a test that fails if the server-side marker string changes without updating this check.

### L4 — Main page body is read unbounded (`pageRes.text()`, 5 s timeout only, no size cap)
- **Location:** `server/agent/geminiService.ts:≈3345` (`const html = await pageRes.text();`, `AbortSignal.timeout(5000)`)
- **What breaks:** a huge or slow-drip page can spike server memory before the timeout fires; asset bodies are capped (2 MB in `measureBodyBytes`) but the page itself is not.
- **Fix:** cap the read (e.g. fail or truncate past 2–5 MB, like the asset path).

### L5 — Perf check false-positives CSS-sized images, failing multi-page builds on valid responsive images
- **Location:** `server/agent/geminiService.ts:≈3240` (`checkPerfOfHtml` — an `<img>` counts as missing dimensions unless it has *both* `width` and `height` attributes)
- **What breaks:** a Tailwind image sized with classes (`w-full h-auto`, `aspect-[16/9]`) is flagged even though layout shift is already prevented; in `checkAllPages` mode this fails the page and burns a repair round telling the model to add attributes it doesn't need.
- **Fix:** also accept a CSS `aspect-ratio` / class-based sizing signal, or downgrade missing-dimensions to advisory when the image has an explicit aspect ratio.

### L6 — ESM `import` in a classic script passes the syntax check, and module import targets are never fetched
- **Location:** `server/agent/geminiService.ts:≈3440–3460` (local `.js` check is `esbuild.transform(jsCode, { loader: 'js' })` with no `format`; asset discovery only covers `src`/`href` attributes)
- **What breaks:** a `.js` file containing top-level `import`/`export` passes the parse check but throws at runtime when loaded via a classic `<script src>`; and `import './missing.js'` inside an inline module or an external `.js` is never resolved or fetched, so a missing import target is never caught. (The parse behaviour is a reasoned inference from the `esbuild.transform` call, not a runtime-proven fact — no code was executed in this audit.)
- **Fix:** pass `format` matching the script's load type (`'cjs'`-style classic vs `'esm'` for `type="module"`), and collect `import … from '…'` / `import('…')` specifiers from checked JS as additional assets to fetch.

---

## Verified present (not findings)

- **Fail-closed core:** `ok` requires HTTP-ok + document structure + no built-in page + no inline/external JS syntax errors + no broken assets + no placeholder markers + no a11y issues (`geminiService.ts:≈3486`); fetch/verify exceptions return `ok: false` (executor `catch`, `verifyBuiltSite` `catch`); the loops append an honest `⚠️ … still failing after N of 2 repair rounds` note instead of claiming success.
- **R3 F-02 intact:** `jsSyntaxErrors` fail the page in every mode, not just `checkAllPages`.
- **H47 intact:** built-in "Live Canvas Ready" page is flagged per page and named explicitly in the repair brief.
- **H48 intact:** a skipped visual QA returns `{ ran: false, passed: false }`, never `passed: true`.
- **S20-M1 intact:** `isUsableMobileShot` requires a present mobile width ≤ 400; an undefined width no longer passes as 0.
- **R4 F5 intact:** `verifyPreviewTargetRefusal` refuses non-`/projects/` and foreign-origin targets before any fetch; loopback fetches go through the raw-fetch branch only for `/projects/*` paths, non-loopback through `fetchAllowlisted`.
- **`selfFetchHeaders` present on all verify fetches:** page fetch, asset GET, and asset HEAD (past the 30-asset cap) all pass it.
- **Repair cap enforced within each loop invocation:** both verify hooks, both `verifyFinalToolRound` guards, and the reviewer branches all respect `MAX_REPAIR_ROUNDS = 2` (the gap is only the per-turn reset across key rotations — H2).
- **360px pass exists:** `runVisualQA` runs desktop + mobile `{ width: 360, height: 800 }`, at most two vision calls per verification.
- **`preview_ready` gated on verification:** in the chat-HTML deploy path and the studio-primary fallback path, `preview_ready` is emitted only when `verification.ok`; on failure only a `⚠️ … verification FAILED` action is sent.

## Could not verify (read-only constraint — no exec/git/tests run)

- **Which recent merge introduced what:** whether any finding above is a regression from `043f127`, `5061437`, `723aa3d`, or `6d305fb` could not be established — no `git` commands were run under this slice's read-only constraint, so no finding here is labelled a regression.
- **`executeToolWithLiveEvents` behaviour:** its definition was not located in the reads; whether it truncates or reshapes the `verify_live_preview` result object is unknown. Either way the call sites I read treat a missing `ok` as failure, so this cannot flip a bad site to success.
- **Auth header through the SSRF allowlist:** `selfFetchHeaders` is passed at every verify call site, but whether `fetchAllowlisted` preserves the `Authorization` header for own-origin (non-loopback) asset fetches was not verified (`server/agent/ssrfFetch.ts` is outside this slice).
- **Screenshot auth / capture mode:** whether `getScreenshot` carries auth for the auth-gated site, and whether it captures viewport-only or full-page (`server/agent/browserWorker.ts` is outside this slice) — H4's below-fold point assumes viewport-only capture from the single-shot-per-viewport code in `runVisualQA`.
- **Frontend gating:** whether the Live Preview iframe is gated on verification success (frontend is outside this slice). Note: a failed build's files remain on disk and served regardless; only the `preview_ready` event and the reply text are gated.
- **Static-server fallback behaviour:** whether missing assets are answered 404 or with a 200 HTML fallback (`server.ts` is outside this slice) — H3 is conditional on the fallback existing, but the missing content-type check is proven from the verify code alone.
