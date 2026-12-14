> **HISTORICAL (2026-12-02 audit)** — most findings here are long fixed; do not read as current truth. Current audit state lives in the pass reports.

# Slice 10 — Search system (read-only audit)

Summary: 6 files read (webSearch.ts full; intentGate.ts full; nexusTools.ts / geminiService.ts / server.ts / browserWorker.ts relevant sections).
Findings: Critical 0, High 3, Medium 7, Low 7. No finding below is claimed as a regression — merge attribution for 043f127 / 5061437 / 723aa3d / 6d305fb could not be verified (no git access under this slice's read-only constraint).

Files read (live main 6d305fb checkout at `~/workspace/wba-audit-20/`):
- `server/agent/webSearch.ts` (full, 286 lines)
- `server/agent/intentGate.ts` (full)
- `server/agent/nexusTools.ts` — `web_search` declaration/dispatcher skimmed, `execWebSearch` (:1623–1636) read
- `server/agent/geminiService.ts` — `search_web` tool declaration and `case 'search_web'` (:4489–4505) read
- `server.ts` — `POST /api/tools/web-search` (:2612–2631) and `GET /api/search` (:2636–2641) read
- `server/agent/browserWorker.ts` — `searchWorkerSites` (:~1537–1556) read

## Verified OK (no finding)

- **No DuckDuckGo-only path remains.** DDG is leg 3 of 4, reached only after the worker chain and SearXNG fail or return only irrelevant results (`server/agent/webSearch.ts:242-258`).
- **Empty results are reported honestly on the nexusTools path and both HTTP routes.** `formatSearchResults` returns `No web results found for "…". Say so honestly — do not invent an answer.` (`server/agent/webSearch.ts:276-278`); `POST /api/tools/web-search` answers `source: 'No results'`, `results: []`, `abstract: ''` (`server.ts:2618-2622`); `GET /api/search` answers `provider: 'none'`, `results: []` (`server.ts:2636-2641`).
- **Every leg has a timeout.** Worker race 12 s, SearXNG 10 s, DDG 5 s, Wikipedia 5 s (`server/agent/webSearch.ts:53-56`); the worker fetch itself is 30 s (`server/agent/browserWorker.ts:1545-1548`).
- **Headline current-question routing works.** `CURRENT_RE` fires before the explain short-circuit, so "what is the gold price today?" is a task (`server/agent/intentGate.ts:159-160,175` vs `:184-188`); "আজ কেমন আছো?" stays casual via the Bengali greeting exclusion (`server/agent/intentGate.ts:174`).

## High

### H1 — Relevance filter drops ALL English results for Bengali-script queries, so Bengali questions get a false "no results"
- **Where:** `server/agent/webSearch.ts:75-90` (`distinctiveTokens` :75-79, `relevantResults` :83-90); stopword list is English-only (`:67-73`).
- **What breaks:** `relevantResults` requires a distinctive query token to appear as a substring in the result's title/snippet/URL. For "সোনার দাম আজ" the only token is `সোনার`; for "বাংলাদেশের খবর" the only token is `বাংলাদেশের` (`দাম`/`খবর` are < 4 UTF-16 units, so the length filter at :79 drops them). English/Latin-script results from the worker chain and SearXNG can never contain those tokens, so every leg's results are filtered to `[]` and the turn ends `{ provider: 'none', results: [] }` — the user is told nothing was found although live results existed. The same failure hits the Wikipedia retry: the leg fetches by `tokens[0]` but re-filters by the full Bengali token (`:200-208` + `:261-263`), and even a Bengali-script result usually fails because the filter needs the exact inflected form (`বাংলাদেশের`, not `বাংলাদেশ`). This is the user's own language (Bengali-first user), so the affected query class is large.
- **Fix:** add a small Bengali→English keyword map for common nouns (সোনা→gold, দাম→price, খবর→news, আবহাওয়া→weather, বাংলাদেশ→bangladesh, চাল→rice, …) and test tokens in both scripts; or skip/soften the filter when the query is non-Latin and all results are Latin-script. Also add Bengali generic words to the stopword set so inflected forms do not become the sole token.

### H2 — `geminiService` `search_web` returns NO Sources footer and NO do-not-invent instruction (the two search executors diverge)
- **Where:** `server/agent/geminiService.ts:4489-4505` vs `server/agent/nexusTools.ts:1623-1636` + `server/agent/webSearch.ts:275-286`.
- **What breaks:** the AI Studio tool loop's `search_web` case returns bare structured data — `{ query, count, results: outcome.results.slice(0, 6), message: "Found N search results" }` — with no `Sources:` footer, no provider name, and no "answer from these results" instruction. On zero results it returns only `message: "No direct search results found"` with `count: 0` and no "say so honestly — do not invent" line. The `web_search` (nexusTools) path does include both. The model therefore cites sources — or refuses to invent — only when it happens to call `web_search` instead of `search_web`; which declaration the model picks is not controlled anywhere in this slice. The "Sources footer always present" property the file header claims (`webSearch.ts:269-274`) holds only on one of the two call paths.
- **Fix:** reuse `formatSearchResults(outcome, query)` in the `search_web` case (same text the nexus path returns), or append the `Sources:` footer plus the honesty line to its return value. While there, align the slice (6 here vs 8 in `webSearch.ts:57`).

### H3 — On a cold Render backend, legs 1 + 2 systematically time out and the answer silently degrades to DDG/Wikipedia (stale, encyclopaedic)
- **Where:** `server/agent/webSearch.ts:53-54` (worker race 12 s, SearXNG 10 s) + `server/agent/webSearch.ts:93-96` (SearXNG is the user's own Render free instance) + `server/agent/browserWorker.ts:1545-1548` (worker is a Render service).
- **What breaks:** both the worker and the SearXNG instance are Render free services that sleep when idle (the codebase itself documents the worker sleeping after 15 min idle and needing up to a 60 s wake — see the `/api/browser/live/stream` comment in `server.ts`). A 12 s race and a 10 s timeout cannot cover that wake, so after idle the two live legs miss and the answer comes from DDG instant answers or Wikipedia — sources with no freshness for a "price today / news today" question. Nothing tells the user the answer came from a stale fallback; the provider is visible only in the model-facing tool text (`via duckduckgo` / `via wikipedia`, `webSearch.ts:279`).
- **Fix:** warm the worker/SearXNG (wake ping) before searching when they are likely asleep, or lengthen the worker race when the SearXNG leg is also cold; at minimum surface the provider and a staleness note in the user-visible answer when the winning leg is `duckduckgo`/`wikipedia` for a time-sensitive query. (Cold-start duration itself was not measured in this slice — no live run was permitted.)

## Medium

### M1 — Relevance filter is ANY-match, and with zero distinctive tokens it passes EVERYTHING (the junk protection switches itself off)
- **Where:** `server/agent/webSearch.ts:83-90` (`tokens.some(...)` at :88; `if (tokens.length === 0) return results;` at :85); token rule `w.length >= 4` at :79.
- **What breaks:** (a) For multi-token queries one shared token is enough — e.g. "Bangladesh cricket schedule" passes a generic "cricket schedule" page that never mentions Bangladesh. (b) For queries whose words are all short or stopwords — "oil price today", "tea price", "IPL news", "gas price" — `distinctiveTokens` is empty, so the filter is bypassed entirely and whatever the leg returned is served, including the NBA/colouring-page junk the filter was built to block (the file's own live-proof example, :64-66). So the filter is strict where it should be lenient (H1) and absent where it should apply.
- **Fix:** require a majority (or all) of the distinctive tokens instead of `some`, and treat 3-letter Latin tokens as distinctive (lower the length floor to 3 for ASCII) so short-word queries still get filtered.

### M2 — No overall time budget: worst case is ~37 s of sequential legs in one turn
- **Where:** `server/agent/webSearch.ts:237-267` (four sequential `try` blocks, each with its own timeout) + `:53-56`.
- **What breaks:** 12 s (worker race) + 10 s (SearXNG) + 5 s (DDG) + 5 s (Wikipedia direct) + 5 s (Wikipedia retry) = ~37 s before the turn can answer, when every leg is slow-but-not-dead. Each leg is individually time-boxed, so the turn never hangs forever, but a user asking a price question can stare at a spinner for half a minute while the agent burns four provider calls.
- **Fix:** add an overall search budget (e.g. 20 s) enforced with a shared `AbortSignal` across legs; skip the Wikipedia retry once the budget is nearly spent.

### M3 — `CURRENT_RE` fires before the explain short-circuit and has no time qualifier, so timeless definitional questions burn the full agent loop + a web search
- **Where:** `server/agent/intentGate.ts:159-160` (bare topic words `news`/`weather`/`price`/`prices`/`breaking` with no time word required) + `:175` (checked before the explain rule at `:184-188`).
- **What breaks:** "what does price mean", "explain what news is", "what is weather" are pure explanations that STEP 7 was built to answer with one cheap direct reply — instead `CURRENT_RE` routes them to the full agent loop, which then calls `web_search` for a definition. Wrong cost, not wrong content, but it directly contradicts the documented explain short-circuit and burns free-tier quota on the commonest question shape.
- **Fix:** split the regex: time words (`today`/`now`/`latest`/`current`/`tonight`/`this week`/`this month`/আজ/এখন/সর্বশেষ/বর্তমান/আজকের) alone route to task; topic words (`news`/`weather`/`price`/খবর/আবহাওয়া/দাম) route to task only with a time word or a concrete subject (gold, Dhaka, Bangladesh, …) present.

### M4 — English greetings containing "today" route to the full agent loop; the greeting exclusion is Bengali-only
- **Where:** `server/agent/intentGate.ts:173-175` (`isGreetingPhrase` = whole-string `GREETING_RE` OR a Bengali-only `(কেমন আছো|…|কি খবর|…)` test).
- **What breaks:** "how are you today?" and "what's up today?" match `CURRENT_RE` (`today`, :160) but match neither half of `isGreetingPhrase` — `GREETING_RE` has no "how are you" / "what's up" alternative (those live in `CASUAL_QUESTION_RE`, which is not consulted here) — so a pure greeting takes the full agent loop instead of the one cheap casual reply. The Bengali equivalent "আজ কেমন আছো?" is correctly excluded, so English and Bengali greetings behave differently.
- **Fix:** include the `CASUAL_QUESTION_RE` phrases (`how are you`, `what's up`, `what can you do`) in the `isGreetingPhrase` test.

### M5 — No rate-limit / quota handling on the keyless legs, no cache, no backoff, no per-caller throttle
- **Where:** `server/agent/webSearch.ts:114-124` (`fetchJson` throws on any `!res.ok`, including 429, with no `Retry-After` handling, no retry, no cooldown) + `:237-267` (every call re-runs all legs) + `server.ts:2612-2631` and `:2636-2641` (neither HTTP route throttles or caches).
- **What breaks:** a 429 from the shared public SearXNG instance, DDG, or Wikipedia is treated exactly like "no results" and the next identical turn hammers the same endpoint again — there is no cooldown, no in-memory cache of identical queries, and no per-pairing rate limit on `/api/search` or `/api/tools/web-search`. Worker-side quota exhaustion (Tavily/Firecrawl keys on the worker) is likewise invisible: `searchWorkerSites` swallows every error to `[]` (`server/agent/browserWorker.ts:1553-1555`), so the site silently falls through with no signal that a quota died. Repeated "gold price today" turns in one session pay the full 4-leg cost every time.
- **Fix:** distinguish 429/503 in `fetchJson` (short per-provider cooldown, honour `Retry-After` when present), cache identical-query outcomes briefly (e.g. 60 s), and add a light per-pairing throttle on the two HTTP routes.

### M6 — The Sources footer sits last, so the orchestrator's 3000-char tool-result cap can cut exactly the footer
- **Where:** `server/agent/webSearch.ts:275-286` (footer appended after all results, `:283-284`) + `:57-58` (`MAX_RESULTS = 8`, `SNIPPET_MAX = 300`); cap stated in the `nexusTools.ts` file header ("Tool results are capped by the orchestrator (3000 chars)").
- **What breaks:** 8 results × (title + up-to-300-char snippet + URL) is ~3–4 KB of tool text, over the 3000-char cap — and because the footer is last, a tail truncation removes the `Sources:` list first, leaving the model an answer with inline URLs in the body but no citable source list. **Could not verify from this slice:** whether the orchestrator applies the same tail-truncate to `web_search` results ( `apiOrchestrator.ts` was out of slice), so this is a risk, not a proven truncation.
- **Fix:** budget `formatSearchResults` to fit (shorten snippets / drop to fewer results when long) with the `Sources:` footer protected — e.g. build the footer first and truncate result lines to fit, never the footer.

### M7 — `CURRENT_RE` misses common current-question words, so those questions cost a fast-model classification call instead of routing locally
- **Where:** `server/agent/intentGate.ts:159-160`.
- **What breaks:** "live score", "match result", "election results", "stock market", "weather tomorrow", and Bengali "আগামীকাল" (tomorrow), "গতকাল" (yesterday), "লাইভ" (live), "আপডেট" (update), "ফলাফল" (result), "স্কোর" (score) contain no listed token. They fall through to `unclear` and the fast-model classifier (`decideIntent`), which usually still says task — but at the cost of a model call per question and with a misclassification risk the local check would not have.
- **Fix:** add `tomorrow|yesterday|live|score|update|results|stock` and `আগামীকাল|গতকাল|লাইভ|আপডেট|ফলাফল|স্কোর` to `CURRENT_RE`.

## Low

### L1 — The worker race does not abort the losing fetch; a slow worker keeps running its 11-leg chain for nothing
- **Where:** `server/agent/webSearch.ts:127-133` (`Promise.race` with a `sleep` — the `sleep` timer is never cleared and the `searchWorkerSites` promise is never aborted) + `server/agent/browserWorker.ts:1545-1548` (the underlying `workerFetch` runs to its own 30 s timeout).
- **What breaks:** when the worker answers at 13 s — just past the race — its results are discarded but the worker still executed the full chain; likewise every race loss leaves a dangling fetch and timer. Wasted worker CPU, no user-visible error.
- **Fix:** race with an `AbortController` shared by `searchWorkerSites`/`workerFetch` and abort the loser.

### L2 — Wikipedia leg fabricates a snippet when the API returns no description
- **Where:** `server/agent/webSearch.ts:222-224` (`desc = … : \`Reference documentation for ${titleText}\``).
- **What breaks:** the model receives invented text presented as a source snippet; if it quotes it, the user reads words Wikipedia never wrote. Rare (descriptions are usually present), and confined to the last-resort leg.
- **Fix:** use an empty snippet (title + URL only) when no description is returned.

### L3 — No query-length cap; an overlong query fails every leg and is misreported as "no results"
- **Where:** `server/agent/webSearch.ts:237-239` (only trims, no max length) + `server/agent/nexusTools.ts:1624` + `server/agent/geminiService.ts:4491` + `server.ts:2636-2641` (400 only when the query is empty).
- **What breaks:** a multi-KB query makes the SearXNG/DDG/Wikipedia URLs overlong (414 / fetch throw) and the worker call fail, so all four legs throw and the user gets "No web results found" for what was really an invalid input.
- **Fix:** cap the query (e.g. 500 chars) in `searchWeb` and return a clear "query too long" error from the executors/routes.

### L4 — Bengali `CURRENT_RE` alternations are unanchored substrings, so ordinary words false-positive to task
- **Where:** `server/agent/intentGate.ts:160` (Bengali alternatives have no boundaries — `আজ`, `দাম`, `খবর`, `এখন` match inside longer words).
- **What breaks:** "আজব কথা" (strange), "বাদাম কিনতে চাই" (almonds — contains `দাম`), "আমি এখনও কাজ করছি" (still working — contains `এখন`), "খবরদার" (beware — contains `খবর`) all route to the full agent loop. Harmless content-wise, wasteful, and the mirror image of the M4 asymmetry.
- **Fix:** match Bengali tokens with explicit boundaries (start/end/space/punctuation lookarounds) instead of bare substring alternation.

### L5 — No de-duplication: the same URL can appear twice in the results / Sources list
- **Where:** `server/agent/webSearch.ts:140-147` (SearXNG), `:166-193` (DDG), `:210-229` (Wikipedia) and the `searchWeb` assembly at `:237-267` — no dedup step anywhere.
- **What breaks:** a provider returning the same URL twice (or the same result under two titles) shows up twice in the answer and twice under `Sources:`, wasting context and looking sloppy.
- **Fix:** dedupe by normalised URL in `searchWeb` before returning.

### L6 — `fetchJson` parses provider JSON with no response-size cap
- **Where:** `server/agent/webSearch.ts:114-124` (`await res.json()` at :123; `MAX_RESULTS` slicing happens only after the full body is parsed).
- **What breaks:** an oversized or hostile provider body is fully parsed into memory before being cut to 8 results. **Could not verify** whether `fetchAllowlisted` (`ssrfFetch.ts`, out of slice) imposes a size cap — if it does, this is already closed.
- **Fix:** check `Content-Length` / cap the reader before `res.json()` if the allowlist fetch does not already do so.

### L7 — Inconsistent result caps between the two executors (6 vs 8)
- **Where:** `server/agent/geminiService.ts:4498` (`outcome.results.slice(0, 6)`) vs `server/agent/webSearch.ts:57` (`MAX_RESULTS = 8`, kept by the nexus path at `server/agent/nexusTools.ts:1632`).
- **What breaks:** nothing user-visible beyond a slightly shorter answer on the `search_web` path; fold into the H2 fix (one shared formatter, one cap).
- **Fix:** as H2 — route both executors through `formatSearchResults` / one shared cap.
