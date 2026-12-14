> **HISTORICAL (2026-12-02 audit)** — most findings here are long fixed; do not read as current truth. Current audit state lives in the pass reports.

# Slice 5 — Model routing — READ-ONLY audit

## Summary
- Files read: 4 — `server/agent/llmClient.ts` (563 lines), `server/agent/modelChain.ts` (~1048 lines), `server/agent/apiOrchestrator.ts` (~6485 lines), `server/agent/vision.ts` (~163 lines). Read-only via `muse.read` only; no exec/git/npm/build/test was run.
- Findings: Critical 0 · High 3 · Medium 5 · Low 4. No regressions of the 4x final-audit fixes found (see "Regression check" at the end).
- Headline: chat routing is cheap-first on both provider branches, the escalation guard provably targets OpenRouter free (never Hydrogen), and 429/401 key handling is sound — but the Gemini branch bypasses the cheap-first tool-loop rule for coding turns, and the 6d305fb escalation guard does not exist at all on the Gemini loop (the primary provider path).

---

## Critical

None.

---

## High

### H1 — Gemini coding turns bypass the cheap-first tool-loop rule (Hydrogen-first on the primary path)
- **Where:** `server/agent/apiOrchestrator.ts:724-734` (`orderGeminiChain`), vs `server/agent/llmClient.ts:549-556` (`routeTurnModel`) and `server/agent/llmClient.ts:27-33` (file header).
- **What breaks:** `orderGeminiChain` applies cheap-first **only** for `turnTask === 'chat'` (line 724: cheap Gemini models first, Hydrogen appended last at line 728). For `coding`/`planning` turns it falls through to lines 731-733: `[opts.primary, ...base]` — primary-first, and the key's stored model defaults to `gemini-4-hydrogen` (`buildEnvGeminiKeys`, `model: 'gemini-4-hydrogen'`). So a coding build on a Gemini key runs the **whole tool loop on Hydrogen**, while the identical build on an OpenRouter/Groq key starts on the cheap model: `routeTurnModel` returns `cheapChain()[0]` for coding **and** chat turns (llmClient.ts:556), and its docstring states "the tool loop runs on the CHEAP model (Tier 1) for coding AND chat turns — Hydrogen is reserved for the plan step (via the planning invoker), debugging and the final review pass". The llmClient header says the same ("the tool loop runs on the CHEAP model … Hydrogen (Tier 2) is called ONLY where its quality matters — the plan step, debugging, and the final review").
- **User-visible impact:** Hydrogen quota burns at very different rates depending on which provider key the turn lands on — Gemini-key builds consume the scarcest quota for every tool round, OpenRouter/Groq-key builds do not. Same prompt, same mode, different cost.
- **Fix (pick one, they contradict today):** either make the `coding` branch of `orderGeminiChain` cheap-first like `chat` (cheap Gemini models first, Hydrogen only via the planning invoker / review pass), or amend the `routeTurnModel` docstring + llmClient header to bless Hydrogen-first coding loops and accept the quota cost. The current code asserts both.
- **Not a regression:** the chat branch cheap-first (merge 5061437) is intact; this is the pre-existing coding-branch ordering that the chat fix deliberately left ("Coding/planning turns keep the old order", orderGeminiChain comment at apiOrchestrator.ts:705-706).

### H2 — The 6d305fb tool-failure escalation guard does not exist on the Gemini loop
- **Where:** guard lives only in `server/agent/apiOrchestrator.ts:3214` (`noteToolCall`, trigger at lines 3260-3263, OpenRouter target at 3268, in-place switch at 3269-3275, cross-provider park at 3283), defined inside `streamOpenAICompatible`. `runGeminiAgentLoop` (the Gemini loop) contains no `noteToolCall`, no consecutive-failure counting, no `firstCheapOpenRouterFreeModel` call and no `EscalateToOpenRouterError` — verified by reading the whole loop; its tool branches call `executeToolWithLiveEvents` directly and only track plan/verify/reviewer state.
- **What breaks:** Gemini is the first/default provider branch (`key.provider === 'gemini'`, apiOrchestrator.ts:5700). On a Gemini key, a cheap loop model that fails 3 tool calls in a row or repeats the same call 3 times just keeps burning rounds until `maxRounds` (16) with no escalation, no model switch (the Gemini loop cannot switch models mid-turn anyway — the `GoogleGenAI` client only serves Gemini ids), and no user-visible escalation message. The 6d305fb escalation only protects non-Gemini turns.
- **User-visible impact:** a stuck cheap model on Gemini wastes the full 16-round budget (and the user's time) on repeated bad tool calls instead of escalating once to OpenRouter free, as the user asked ("ওপেনরাউটার করে দাও হাইড্রোজেন বাদ দিয়ে").
- **Fix:** mirror the guard in `runGeminiAgentLoop`: track consecutive failures / repeated identical calls, and on trip throw `EscalateToOpenRouterError(firstCheapOpenRouterFreeModel())`. The outer catch already handles it — apiOrchestrator.ts:6061 parks `escalatedOpenRouterModel` and the next attempt prefers an OpenRouter key (line 5567: `selectBestKey(activePool, escalatedOpenRouterModel ? 'openrouter' : preferredProvider, …)`). No new outer-loop plumbing is needed.
- **Not a regression:** the guard is new in 6d305fb; this is incomplete coverage of that merge, not a reverted audit fix.

### H3 — `turnReasoningEffort` ignores mode routing, so General-mode "why" questions get `reasoning_effort='high'` on the cheap model
- **Where:** `server/agent/llmClient.ts:560-562` (`turnReasoningEffort` calls `classifyTask(prompt)` only — no `mode`, no `taskOverride`), vs `server/agent/llmClient.ts:518-529` (`modeTurnTask`: General/search/image map reasoning → `'chat'`), consumed at `server/agent/apiOrchestrator.ts:5932` (`const turnEffort = turnReasoningEffort(initialLastMessage)`) and applied to the payload in `streamOpenAICompatible`.
- **What breaks:** `modeTurnTask` decides a "why" question in General mode is a cheap-model turn, but `turnReasoningEffort` independently returns `'high'` for the same prompt, so the cheap model is still asked to reason hard. That contradicts the mode budget decision ("reasoning in General mode runs on the cheap model", modeTurnTask comment) and can cost more / 400 on cheap models that reject the flag (the 400-without-effort retry exists in `chatOnce`, but wastes a call). Second asymmetry: the Gemini loop never applies reasoning effort at all (`runGeminiAgentLoop` takes no effort parameter and sets no thinking config), so the same reasoning turn runs at high effort on OpenRouter/Groq and at model default on Gemini.
- **User-visible impact:** inconsistent cost/quality for reasoning questions across modes and providers; General-mode cheap turns pay high-effort pricing/behaviour they were routed away from.
- **Fix:** change the signature to `turnReasoningEffort(prompt, taskOverride?: TaskKind)` and return `'high'` only when the effective task is `reasoning`/`planning` (i.e. pass the handler's `turnTask`, apiOrchestrator.ts:5527); apply the same effort on the Gemini path (thinking config) or document the asymmetry as intended.

---

## Medium

### M1 — `classifyTask` false-positives on question words, escalating plain questions to the coding (Hydrogen-first) chain
- **Where:** `server/agent/llmClient.ts:474-475` (`codingRe` includes `\bdesign\b`, `\bstyle\b`, `\bpage\b`, `\bpreview\b`, `\bapp\b`, `\bform\b`, `\bbutton\b`, `\bapi\b`, `\bchange\b`, `\badd\b` with no build-verb requirement).
- **What breaks:** "what style is this website?", "what does this API do?", "what's on this page?" all match `codingRe` → `'coding'` → in General mode `modeTurnTask` (llmClient.ts:521-522) escalates them to the coding chain, i.e. Hydrogen-first on Gemini. Merge 723aa3d's mode routing relies on `classifyTask` to detect a "genuine build/coding request", and the classifier over-fires on bare nouns that appear in ordinary questions.
- **User-visible impact:** plain questions burn Hydrogen quota on the Gemini path for no reason; the mode-routing fix is only as good as this keyword list.
- **Fix:** require a build/action verb (`build|make|create|fix|edit|add|remove|deploy|clone|…`) alongside bare nouns like `design/style/page/preview/app/api`, or demote question-form prompts (leading `what|why|how|which …` + noun, no build verb) before the coding test. Keep the existing `\b` word-boundary fix intact.

### M2 — Translation override false-positives when the dominant intent is building
- **Where:** `server/agent/llmClient.ts:464-466` (`translationRe` matches bare `translate`, `in english`, `to english`, `into bengali`, … anywhere; the override returns `'chat'` unless `codePortRe` at lines 462-463 matches).
- **What breaks:** "build a shop and explain it in English", "translate the button labels and build the page" → `'chat'`, even though the turn is a genuine build. In General/unknown mode on Gemini that means cheap-first instead of the coding chain for a real build (on the OpenAI branch the first model is cheap either way, so the impact there is only the failover task class). The override was written for the trailing-instruction case ("বাংলায় বলো" after pasted content) but has no positional or dominance check.
- **User-visible impact:** build requests that mention a language get the cheap chain on Gemini instead of the coding chain — slower/weaker builds for a prompt that is mostly a build.
- **Fix:** apply the override only when the translation phrase is the trailing instruction (or the prompt has no build verb/noun outside the translated span); e.g. test `translationRe` on the last sentence/clause, or require the absence of `codingRe` outside a `[^.]{0,80}` window around the translation phrase.

### M3 — Bengali-only build prompts misclassify as `chat` (no Bengali words in `codingRe`)
- **Where:** `server/agent/llmClient.ts:474-475` (`codingRe` is English-only); contrast `WORKSPACE_ARTIFACT_RE` / `FRONTEND_SIGNAL_BN_RE` in `server/agent/apiOrchestrator.ts`, which do include Bengali (`বানাও`, `তৈরি করো`, `সাইট`, `অ্যাপ`, `কোড`, `দোকান`, …).
- **What breaks:** "একটা দোকানের ওয়েবসাইট বানাও" / "দোকান বানাও" contains no English keyword → `'chat'` (unless a `reasoningRe` word matches). `modeTurnTask`'s `'coding'` mode saves it (always `'coding'`), but in General mode — the handler default (`mode = "general"`, apiOrchestrator.ts) — and in unknown mode it stays cheap/chat: the build still runs (cheap model + tools) but never gets the coding chain / Hydrogen-first on Gemini, unlike the same request written in English.
- **User-visible impact:** Bengali-first users (the user's own language) get systematically weaker routing for build requests than English prompts do.
- **Fix:** add Bengali build words to `codingRe` (e.g. `বানাও|বানান|তৈরি করো|তৈরি কর|ঠিক করো|পরিবর্তন|সাইট|অ্যাপ|কোড|ওয়েবসাইট|দোকান|গেম|ড্যাশবোর্ড` — mirroring the existing Bengali regexes in apiOrchestrator.ts). Note `বাংলায়`/`বাংলা` alone must stay excluded, per the existing comment at llmClient.ts:459-461.

### M4 — `describeImage` always uses the planning (Hydrogen-first) chain, even for casual image Q&A
- **Where:** `server/agent/vision.ts:35-36` (`describeImage` → `planningChain()`), called from `handleOrchestratedChat` for any turn with an image that is a task turn **or** asks about the image (`asksAboutImage`), including casual "what's in this image?".
- **What breaks:** a casual image question burns a Hydrogen vision call, contradicting "casual/chat never uses Hydrogen" (`chatChain` comment, llmClient.ts:181-186) and the mode budget (`image` mode → `'chat'`, llmClient.ts:525-527). The file's own comment (vision.ts:75-78) says `describeImage` "stays on planningChain()" because it is "NOT browsing" — true for build-from-design, but the casual-Q&A case is not distinguished from the build case.
- **User-visible impact:** every "what's in this image?" costs Hydrogen quota; a cheap vision model would answer it.
- **Fix:** use `browserVisionChain()` (3.8-flash first, no Hydrogen — vision.ts:79-81) when the turn is casual / `asksAboutImage` and the brief does not feed a build; keep `planningChain()` only when the brief feeds a build turn.

### M5 — Escalation fallback is an unverified hardcoded model id
- **Where:** `server/agent/llmClient.ts:219-223` (`firstCheapOpenRouterFreeModel` returns `'google/gemma-4-31b-it:free'` when no `:free` model is found in the cheap chain). Cold boot: `verifyLive` returns `[]` when the catalog is empty (`server/agent/modelChain.ts:846-848`), so `cheapChain()` is just `['auto:fast']` and the fallback always fires.
- **What breaks:** the fallback id is never verified live in that path, violating the file's own rule ("Never returns an unverified hardcoded model ID — the floor is the router's named chains", llmClient.ts:168-169). If Gemma 4 free is delisted from OpenRouter, the escalation switch 404s; the OpenAI loop self-heals via `nextAfterFailure`, but a round is wasted, and on the Gemini path (once H2 is fixed) the escalation would be lost entirely.
- **User-visible impact:** the escalation meant to rescue a stuck turn can itself fail on a stale hardcoded id, exactly when the catalog is empty (cold boot) and the guard is most needed.
- **Fix:** return `null` when nothing is verified and let the caller skip escalation (or fall back to a router profile such as `auto:smart` / `auto:balanced`, which the router resolves live) instead of a hardcoded model id.

---

## Low

### L1 — Chat branch unconditionally appends Hydrogen last, even when it is not live
- **Where:** `server/agent/apiOrchestrator.ts:728` (`const ordered = [...cheapFirst, ...rest, 'gemini-4-hydrogen']`) and the cold-boot `defaults` list at lines 716-722 (used whenever `opts.live` is empty).
- **What breaks:** the appended Hydrogen is not filtered through `isModelLive` / the `failed` set is the only filter (line 729). If Hydrogen is dead, retired, or never in the catalog and the turn actually reaches the last resort, the loop attempts a dead model instead of ending on a live cheap model. Same for the hardcoded `defaults` fallback on a cold boot.
- **User-visible impact:** rare — the comment says the last resort "should essentially never be reached" — but when it is reached, the turn fails instead of degrading gracefully.
- **Fix:** filter the appended `'gemini-4-hydrogen'` (and the `defaults` list) through the live catalog when the catalog is non-empty.

### L2 — `FREE_LLM_API_ROUTING=off` is honoured in some places but not others
- **Where:** honoured in `routeTurnModel` (llmClient.ts:550), `orderGeminiChain` chat branch (apiOrchestrator.ts:724, `routingOff`), and `turnReasoningEffort` (llmClient.ts:561). **Not** honoured in `chatChain()`/`chatOnce` default chain (llmClient.ts:193), the planner sub-call `planningChain()` (apiOrchestrator.ts:5943), or `modeTurnTask` (llmClient.ts:518 — no routing-off parameter), which still decides the failover task class inside `streamOpenAICompatible`.
- **What breaks:** "routing off preserves old behaviour" is only true for the first-model choice; mode-driven task selection and planner-chain selection still apply with routing off.
- **User-visible impact:** small — an operator who sets `FREE_LLM_API_ROUTING=off` expecting the pre-routing behaviour still gets mode-derived failover and planning-chain planner calls.
- **Fix:** thread `routingOff` into `modeTurnTask` (fall back to `orchestratorTurnTask` when off) and document that `off` covers first-model choice only, or extend it to the planner sub-calls too.

### L3 — Exclusion list misses `*-flash-lite-image` models
- **Where:** `server/agent/modelChain.ts:146-165` (`EXCLUDED_MODEL_PATTERNS`). `/flash-image/i` (line 156) does **not** match `flash-lite-image` — e.g. `gemini-3.1-flash-lite-image`, which `normalizeModelName` lists as a valid Gemini model (apiOrchestrator.ts:607). If live Gemini discovery lists such an image model, it enters text chains (it scores via the flash-lite pattern, modelChain.ts:82) and `generateContent` returns an image, not text.
- **What breaks:** an image-generation model could be picked for a text/tool-loop turn.
- **Could not verify:** whether Google's live `/v1beta/models` list currently contains a `*-flash-lite-image` id — that needs a live catalog read, which this read-only audit could not do.
- **Fix:** add a pattern such as `/-image/i` (or `/flash-lite-image|gemini-3-pro-image/`) to `EXCLUDED_MODEL_PATTERNS`; check it does not collide with any legitimate text model id.

### L4 — `gemini-2.5-pro` is treated as both free and deprecated; `gemini-3.1-pro`'s free status is assumed, not verified
- **Where:** `server/agent/modelChain.ts:83` scores `gemini-2.5-pro` 85/88/85 (tier 1) and it is a configured free model — but `normalizeModelName` (apiOrchestrator.ts:589-598) rewrites **any** model containing `'2.5'` to `gemini-3.5-flash-lite` as "deprecated". Both cannot be right: either 2.5-pro is live (chains may use it, keys should not be rewritten) or it is retired (it should be excluded, not scored 85). Separately, `gemini-3.1-pro` is in `validGeminiModels` (apiOrchestrator.ts:603) and the curated live list, but is **not** in `CONFIGURED_FREE_MODELS`, **not** in `FAMILY_SCORES`, and **not** in `EXCLUDED_MODEL_PATTERNS` — so a stored key model of `gemini-3.1-pro` passes `gateGeminiPrimary` (apiOrchestrator.ts:672, only `isModelExcluded` blocks) and is attempted. The code comments only ever call `3.1-pro-preview` paid-only; plain `3.1-pro`'s free status is assumed.
- **User-visible impact:** a stale stored model could be attempted and 404/402, or a live free model could be needlessly rewritten to Flash-Lite on every `loadSecrets`.
- **Could not verify:** whether `gemini-2.5-pro` / `gemini-3.1-pro` are currently served on the free tier — needs a live Gemini model-list read.
- **Fix:** settle 2.5-pro one way (exclude it if retired, else drop the `'2.5'` rewrite for the `-pro` id); confirm 3.1-pro's tier from Google's live list and either add it to the configured free models or to the exclusion list.

---

## Verified OK (checked, no finding)

- **Cheap-first for chat on both branches:** `orderGeminiChain` chat branch (apiOrchestrator.ts:724-729) is cheap-first with Hydrogen last; `routeTurnModel` returns `cheapChain()[0]` for chat and coding (llmClient.ts:549-556); `chatChain()` is the cheap chain only (llmClient.ts:193-195). A plain "hi" no longer burns Hydrogen on either branch.
- **Escalation target is OpenRouter free, never Hydrogen:** `firstCheapOpenRouterFreeModel` (llmClient.ts:219-223) only returns `:free` ids with `providerOf` `openrouter`/`freellmapi`; the guard's in-place switch (apiOrchestrator.ts:3269-3275) and parked cross-provider path (3283, caught at 6061, next key prefers `openrouter` at 5567) both use that value. No code path sets Hydrogen as an escalation target.
- **Explicit user pick honoured:** `explicitGeminiModel` (apiOrchestrator.ts:4910-4912) flows into `buildGeminiModelChain(..., Boolean(explicitGeminiModel))` (5579-5580 and 5712), and `orderGeminiChain` skips the cheap-first chat branch when `explicitPrimary` is true (apiOrchestrator.ts:724). Paid/retired explicit picks are still gated by `gateGeminiPrimary` (apiOrchestrator.ts:672 + 5537) — the pick is honoured only if it is a free, live model.
- **Paid-only/retired models never attempted (in the audited paths):** `isModelExcluded` (modelChain.ts:167-170) covers argon/neon/carbon, `pro-preview`, media models, 3.7-flash and non-lite 3.5-flash; it is applied at catalog ingestion, in `verifyLive` (modelChain.ts:846-848), in `getChainForTask` (modelChain.ts:984), and in `gateGeminiPrimary` for stored primaries. `buildEnvOpenRouterKeys` falls back to a live-discovered `:free` default (apiOrchestrator.ts:837).
- **429 same-model-next-key:** Gemini 429s record the (model, key) pair and only drop the model when every Gemini key has 429'd on it (`shouldDropGeminiModel`, apiOrchestrator.ts:659-663, called at 5807; model dropped at 5809, key rotation at 5821). 404/503 (model unavailable) fall through to the next model on the same key; 401/auth is a per-key problem and never blacklists the model.
- **401 permanent disable:** the outer catch disables the key in memory (`key.isActive = false`) and persists it via `recordKeyCooldown(..., 401)` → `persistDisableKey` (apiOrchestrator.ts:6135; `recordKeyCooldown` 401 branch persists the disable, and `selectBestKey` skips disabled keys). Re-enable is only via a successful `testApiKey`.
- **Mode routing mapping:** `modeTurnTask` (llmClient.ts:518-529) — general = chat unless classified coding; coding = always coding; search/image = always chat; unknown/missing = text classification (`reasoning` → `planning`). The handler computes it once (`turnTask`, apiOrchestrator.ts:5527) and feeds both `buildGeminiModelChain` (5549) and the OpenAI branch's `routeTurnModel(..., turnTask)` (apiOrchestrator.ts:5929-5931), so no provider bypasses mode routing for the first model.
- **Browser vision is Hydrogen-free:** `BROWSER_VISION_SEED` (vision.ts:73) is 3.8-flash → 3.5-flash-lite → Gemma 4 free, verified live, with `auto:smart` as the floor (vision.ts:79-81) — used by `describeLiveView` and `visualQACheck`.
- **Key rotation / failover state is sound:** `recordModelFailure` parks RPD until midnight Pacific and RPM/TPM for ~65s (modelChain.ts `recordModelFailure`); `getChainForTask` skips unhealthy models (modelChain.ts:988); `nextAfterFailure` returns the entry *after* the failed model (modelChain.ts `nextAfterFailure`).

## Could not verify (read-only audit, no live calls)

- Whether the live catalogs currently list the seed ids (CHEAP/CODING/PLANNING seeds, Gemma 4 free, Nemotron, Particle-1) — needs a live FreeLLMAPI/OpenRouter/Gemini fetch.
- What the router profiles `auto:smart` / `auto:balanced` / `auto:fast` resolve to inside the embedded router (`server/router/` is outside this slice). If `auto:smart` can serve Hydrogen, the no-Hydrogen guarantee for the browser-vision floor (vision.ts:80) and the `getChainForTask` floor (modelChain.ts:967-971, 1002-1004) would not hold; if `auto:fast` can serve a non-cheap model, the cheap-chain floor (llmClient.ts:207) would not hold either.
- Whether `gemini-3.1-pro` and `gemini-2.5-pro` are on the free tier (see L4), and whether any `*-flash-lite-image` id is currently listed by Google (see L3).
- `chatOnce`'s embedded-router path passes only `chain[0]` to `routeChatCompletion` (llmClient.ts, embedded branch) — whether the router itself walks the rest of the chain on failure could not be verified from these files.

## Regression check (vs the 4x final audit, 313 findings fixed at main c082c98)

No finding above re-reports a fixed audit bug. Spot-checked and intact at main 6d305fb: chat cheap-first (5061437) — apiOrchestrator.ts:724-729; classifier word boundaries (723aa3d) — llmClient.ts:474-477, all alternatives `\b`-wrapped; translation override (723aa3d follow-up) — llmClient.ts:464-466; paid-model exclusion gate (STEP 16) — apiOrchestrator.ts:672, 5537; 401 disable (Phase 4B) — apiOrchestrator.ts:6135; 429 same-model-next-key (shouldDropGeminiModel) — apiOrchestrator.ts:659-663, 5807. H2 is incomplete coverage of the **new** 6d305fb escalation merge, not a regression of an audit fix.
