> **HISTORICAL (2026-12-02 audit)** — most findings here are long fixed; do not read as current truth. Current audit state lives in the pass reports.

# Slice 18 — Usage metering + budgets (READ-ONLY audit)

Summary (3 lines):
- Files read: server/agent/usage.ts, server/agent/keyState.ts, server/agent/modelChain.ts, server/router/keys.ts, server/router/index.ts, server/router/providers.ts, server/agent/apiOrchestrator.ts (offsets 0–1494), server/agent/llmClient.ts (offsets 0–565), server.ts (usage/secrets/router sections), src/components/Dashboard.tsx.
- Findings: Critical 0 · High 2 · Medium 5 · Low 5. No finding is a regression of a 4x-final-audit fix (see "Regression check" below); H1 is an explicitly carried known gap (M2).
- Line numbers marked `~` are offset-derived approximations (±3 lines); unmarked ones were counted from a read whose first line is known. No code was executed; anything not readable from the code is marked "could not verify".

## Critical

(None.)

## High

### H1 — CARRIED (M2): router Usage tab is still global — any pairing sees every pairing's usage
- `server.ts:3186-3189` (comment) + `server.ts:3224` (`app.get('/api/router/usage', … res.json(await routerUsageSummary())` — no owner argument) + `server.ts:3223` (`/api/router/status` embeds the same global usage via `routerStatus()`).
- `server/router/index.ts` (`routerUsageSummary()`): aggregates the global `usageByModel` map; the function takes no owner parameter and the records carry no owner field. `routerStatus()` returns the same global `usage` alongside the pairing-filtered key list.
- What breaks: the Dashboard Usage tab's headline numbers ("Requests", "Total tokens", per-model rows) are server-wide. A second paired browser sees the owner's total request/token counts per model and how busy each model is — the exact cross-pairing leakage M2 was about. The per-agent half of the same tab IS scoped (`server.ts:3230` → `agentUsageSummary(ownerKey…)`), so the two halves of one tab disagree about whose usage they show.
- This is NOT a regression: the code comment at `server.ts:3186-3189` states it outright ("Usage is NOT filtered here … scoping it needs a usage-schema change, out of this cluster"). It is carried, unchanged, from the 4x audit.
- Fix: stamp each router usage record with the calling pairing's owner key (same `ownerKeyForPairing(resolvePairingId(req))` the agent-usage route already uses) and filter `routerUsageSummary(ownerKey)`; until then, label the router half of the Usage tab "server-wide" so the user is not misled into thinking it is theirs alone.

### H2 — Dashboard per-agent totals undercount the ledger for any turn with >10 steps
- `server/agent/usage.ts:499` (`trimStepsForRetention` keeps first 2 + last 8 steps) + `server/agent/usage.ts:513` (`persistTurnUsage` stores the full `byAgent` aggregates alongside the trimmed steps) + `server/agent/usage.ts:543` (`agentUsageSummary` returns those `byAgent` totals).
- `src/components/Dashboard.tsx` (`agentTotals` / `agentRowsForTurn`): recomputes per-agent tokens by summing only `turn.steps` — the already-trimmed list — and its `AgentUsage` type omits the summary's `byAgent`/`totalRequests`/`totalTokens` fields entirely, so the correct aggregates are fetched and then ignored.
- What breaks: a normal coding turn carries ~30 steps, so the "Per-agent tokens" section and every per-turn row show only 10 steps' worth of tokens while the turn's own `totalTokens` aggregate is correct. The UI understates real usage (e.g. coder tokens) and contradicts itself within the same tab. This is a UI-vs-ledger mismatch, not an invented number — but the numbers shown are wrong.
- Fix: render the summary's `byAgent` for the totals section. For per-turn rows, either persist `byAgentPc` (prompt/completion split) per turn — `persistTurnUsage` currently stores `byAgent` {requests, tokens} but not the in/out split, so the in/out split cannot be reconstructed from trimmed steps — or show per-turn totals from `turn.byAgent` and mark the in/out split "detail trimmed".

## Medium

### M1 — Shared Groq / OpenRouter daily caps are NOT enforced — the per-key gate under-counts by design
- `server/agent/keyState.ts:58-61` (`DAILY_BUDGET_BY_PROVIDER`: groq 1000, openrouter 50) + `server/agent/keyState.ts:75-79` (`isOverDailyBudget` compares one key's `usesToday` against the budget). The file's own Phase 3 comment admits the gap: Groq's 1,000/day and OpenRouter's 50/day are shared org/account-wide, so a per-key check "can only UNDER-count shared usage".
- What breaks: 11 Groq keys × 1,000 = the gate allows up to 11,000 requests/day against a 1,000 org cap; 8 OpenRouter keys × 50 = 400 against a 50 account cap. The daily cap is enforced per key, not per shared pool, so the provider 429s mid-build and failover has to absorb it. The only shared-pool enforcement is the in-memory OpenRouter counter (see M2), which covers OpenRouter only and does not survive restarts.
- Fix: keep a persisted shared day-counter per provider (same store as `keyState.ts`, keyed `provider:<day>`), bump it on every success, and consult it in `listRouterKeys` / `selectBestKey` alongside the per-key check.

### M2 — OpenRouter shared-pool (50/day) accounting is in-memory only and over-counts retries
- `server/agent/modelChain.ts` (`noteModelAttempt` increments `openRouterPoolDay.count` for OpenRouter/`:free` models; `isHealthy` returns false at ≥50). The counter lives only in process memory — a restart/redeploy resets it to 0 while OpenRouter still counts the day's usage, so the gate passes and the provider 429s. It is also incremented once per key attempt inside `routeChatCompletion`'s inner key loop, so one model tried across 8 keys burns 8 of the 50 in the counter for what the provider may count as fewer requests — the counter can exhaust the pool early and drop OpenRouter models for the rest of the day.
- What breaks: after any redeploy, OpenRouter free models look healthy until the provider 429s them one by one; conversely a single turn with heavy key rotation can park OpenRouter prematurely.
- Fix: persist `openRouterPoolDay` (same pattern as `keyState.ts` day buckets, Pacific-day keyed) and increment it once per served request (on success / on provider response), not once per key attempt.

### M3 — Gemini daily budget contradicts itself across the two subsystems (500/day enforced vs Infinity assumed)
- `server/agent/keyState.ts:58-59` enforces `gemini: 500` per project (`isProjectOverDailyBudget`, consulted by `listRouterKeys`), while `server/agent/modelChain.ts` (`dailyCap`) returns `Infinity` for Gemini with the comment that Google publishes no fixed free-tier numbers for Hydrogen and limits are "observed via 429s, not guessed".
- What breaks: if Hydrogen's real per-project cap is below 500, the gate under-enforces and the provider 429s; if it is above 500, the gate over-blocks — keys are dropped from selection while quota remains, and the user can get "no live model" errors despite having quota. Either way one of the two subsystems is wrong about the same number.
- Fix: pick one source of truth — either make the Gemini budget observed-only (drop the 500 from the pre-send gate and rely on RPD parks, as `modelChain.ts` argues) or document 500 as an explicit safe default, make it configurable, and surface in the Keys tab when the gate (not the provider) drops a key.

### M4 — The "401 = permanently disabled" guarantee lives in callers, not in the primitive
- `server/agent/keyState.ts:441-445` (`recordKeyFailure` with status 401 sets status `'limited'` + 24 h park — it does NOT set `'disabled'`). Permanent disable only happens because two callers add a second call: `server/router/keys.ts` (`recordRouterKeyFailure` → `recordKeyFailure` then `disableKey`) and `server/agent/apiOrchestrator.ts` (`recordKeyCooldown` with status 401 → `persistDisableKey`).
- What breaks: any present or future path that records a 401 through `recordKeyFailure` alone revives the dead key after 24 h and retries it indefinitely. Separately, `server/agent/llmClient.ts` (`chatOnce`, external-FreeLLMAPI path) has no 401 handling at all — a 401 throws a generic error without recording a model failure or disabling anything (that path only runs when an external `FREE_LLM_API_URL` + key are configured; the default embedded-router path is covered by the router).
- Fix: make `recordKeyFailure(…, {status: 401})` itself set status `'disabled'` (callers' extra `disableKey` then becomes a harmless no-op), and add a 401 branch to `chatOnce`'s external path that records the failure and moves to the next model instead of aborting the chain.

### M5 — Keys added in the Keys tab can never carry a Gemini project label, so same-project keys escape the project budget
- `server.ts:3208` (`POST /api/router/keys` calls `addRouterKey(provider, clean, undefined, ownerKey…)` — `projectId` is hardcoded `undefined`; the bulk-add flow in the Dashboard uses the same route). `normalizeProjectId` exists and the secrets-panel flow stores labels, but the Keys tab has no label input.
- What breaks: two Gemini keys that actually belong to one GCP project are each treated as their own project unit (`key:<fingerprint>`), so the project-budget gate allows 500/day per key instead of 500/day shared — the provider 429s at the real shared cap while the gate still reports headroom.
- Fix: accept an optional `projectId` in `POST /api/router/keys`, validate it with the existing `normalizeProjectId`, and pass it to `addRouterKey`.

## Low

### L1 — Budget check-then-send race (TOCTOU): two concurrent turns can both pass at 499/500
- `server/router/keys.ts` (`listRouterKeys` checks `isProjectOverDailyBudget` / `isKeyOverDailyBudget`) and `server/agent/apiOrchestrator.ts` (`selectBestKey` checks the in-memory counters) both read the count, then the call sends with no lock or atomic increment in between.
- Impact: small overshoot past a daily cap (one extra request per racing turn); the provider 429 then parks the key, so it self-corrects. Single-user traffic makes this rare.
- Fix: increment-then-check (reserve a use before sending, refund on failure) or serialise selection+send per provider.

### L2 — Verify-on-save test calls burn one uncounted request per new key
- `server.ts` (`verifyNewSecretsKeys` / `verifyRouterKey` → `testApiKey`) performs a real `generateContent` call, but `testApiKey` never calls `recordKeySuccess`, so the request is not counted in `usesToday` / the project budget.
- Impact: each key added or re-verified consumes 1 request of the daily budget invisibly; negligible at normal scale, but it is an unmetered use.
- Fix: record the successful verify as a use (or exempt exactly one verify call per key per day and say so).

### L3 — Router Usage tab presents estimates as exact numbers (no `estimated` flag)
- `server/router/index.ts` (`meterStreamUsage` falls back to a ~1-token-per-4-chars estimate when no usage chunk arrives; `recordUsage` stores plain `{requests, promptTokens, completionTokens}` with no `estimated` field), unlike the agent ledger where `UsageStep.estimated` is carried end-to-end. `server/router/providers.ts` sets `stream_options: {include_usage: true}`, but whether each provider honours it could not be verified from code (see "Could not verify").
- Impact: when a provider sends no usage chunk, the Usage tab shows character-count estimates indistinguishable from provider-reported tokens.
- Fix: add an `estimated` flag to the router usage record and show "~est" per row, as the agent-usage section already does.

### L4 — Per-key usage attribution is recorded but never surfaced (two "uses" counters that can disagree)
- `server/router/index.ts` records per-key requests in `usageByKey` (12-char fingerprint prefix), but `routerUsageSummary()` returns only `byModel` — `byKey` is never returned by any endpoint or rendered. The Keys tab's `uses` comes from a different counter (`RouterKey.uses` / persisted `totalRequests` in `keyState.ts`).
- Impact: the per-key ledger is dead data, and the two counters can disagree (e.g. after a restart, or for streamed vs non-streamed paths), so "uses" in the Keys tab and "requests" in the Usage tab need not match.
- Fix: either return `byKey` from `routerUsageSummary` and show per-key requests in the Usage tab, or delete the `usageByKey` bookkeeping.

### L5 — Agent-loop persisted steps drop `keyName`, so per-key attribution is lost for main-loop turns
- `server/agent/usage.ts:515-524` (`persistTurnUsage` maps steps to `{agent, kind, model, provider, …}` — `UsageStep.keyName` is not copied). The in-memory `TurnUsage` can carry it; the disk ledger cannot.
- Impact: the Usage tab can never say which key served an agent-loop turn, only which model/provider. Minor — the router ledger has the per-key data for router-path calls.
- Fix: include `keyName` (or the fingerprint prefix, never the value) in the persisted step shape.

## Verified OK (no finding)

- **401 disable on the live paths:** router path (`recordRouterKeyFailure` → `disableKey`, 30-day in-memory park + persisted `'disabled'`) and orchestrator path (`recordKeyCooldown` status 401 → `persistDisableKey`); `selectBestKey` filters `disabled` keys and its fallback excludes keys whose `lastError` contains "Invalid API key", so a dead key is not retried when every key is dead.
- **Pre-send budget gates exist on both selection paths:** `listRouterKeys` drops over-budget keys (Gemini per-project via `isProjectOverDailyBudget`, Groq/OpenRouter per-key via `isKeyOverDailyBudget`) and disabled keys before sorting; `selectBestKey` applies the same project/per-key budget filter from the rehydrated in-memory counters.
- **Retry-After is respected:** `Math.max(65, Retry-After)` in `keyState.ts:455` (`recordKeyFailure`), the same floor in `modelChain.ts` (`recordModelFailure`) and `server/router/keys.ts` (`recordRouterKeyFailure`, via `parseRetryAfter`, which parses HTTP-date values — not `parseInt`); RPD parks until midnight Pacific (`nextMidnightPacificMs`).
- **Rotation before limits:** sticky-key-first + least-used/cooldown ordering in `selectBestKey`, per-minute pacing in `paceAndTrackKeyRound` (waits when near `rpmLimit`), RPM filter in `selectBestKey`, and same-model-next-key-first rotation in `routeChatCompletion`'s inner key loop.
- **Daily counts survive restarts:** `keyState.ts` persists `usesToday`/`dayBucket` (Pacific-day keyed) and `loadSecrets`/`rehydrateKeyStats` restores them, including the per-project uses map.
- **Agent usage is correctly owner-scoped:** `usage.ts:503` stamps `owner: getSessionOwner(sessionId) ?? 'legacy'` at persist time; `usage.ts:551-553` filters on it when an owner is given; `server.ts:3230` passes the caller's pairing-derived owner key. Legacy (unstamped) rows count as legacy-owned, matching the rest of the S18 rules.
- **Agent usage numbers are honest about estimates:** `estimated` is carried on steps, totals, and persisted rows, and the Dashboard labels estimated agents "~est"; tester is zero-filled by construction.

## Regression check (merges 043f127, 5061437, 723aa3d, 6d305fb)

- Could not diff the merges (read-only slice: no `git`/exec allowed in the checkout), so no finding here is claimed as a regression.
- None of the findings above matches a 4x-final-audit fix being undone: H1 is explicitly documented in the current code as carried, H2 concerns the R3 retention trim interacting with a Dashboard that predates it (the trim itself and the `byAgent` aggregates are the R3 fix, working as designed — the Dashboard simply never consumed the aggregates), and M1–M5 are pre-existing design limitations, several of them documented in the code's own comments. No 4x-audit fix was found reverted in the files read.

## Could not verify

- Whether the orchestrator's direct Gemini path (GoogleGenAI SDK, main agent loop in `apiOrchestrator.ts` beyond the offsets read) calls `recordKeySuccess` / `recordKeyCooldown` / `recordKeyRateLimit` on every attempt — the router path and the helper functions themselves were verified, the main-loop call sites were not fully read in this slice.
- Whether Gemini/Groq/OpenRouter actually honour `stream_options: {include_usage: true}` on their OpenAI-compatible endpoints (`server/router/providers.ts` asserts they do); if any provider ignores it, L3's estimates are the numbers shown.
- Live behaviour of any gate (no execution allowed): all findings above are from code reading only.
