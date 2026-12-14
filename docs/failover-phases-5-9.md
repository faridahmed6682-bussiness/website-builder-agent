> **HISTORICAL branch/worktree header below — the work has since merged.** Read the design content, ignore branch/HOLD-PUSH lines.

# Failover — Design Doc, Phases 5–9

**Scope:** the multi-key failover system in this repo: per-project budgets,
the no-key gate, verify-on-save, 401 handling, key leasing, usage
attribution, and the parallel-coder cap.

**Worktree / branch / base:** `~/workspace/wba-failover-docs`,
branch `feat/failover-docs`, base `9596ee1`
("Merge branch 'feat/failover-p5-router' into feat/failover-p5-full").
This revision covers the full Phases 5–9 track as implemented across
its piece branches (p6a `6ace7dd`, p6b `1924aa5`, p6c `674201c` +
`a4c0a5c`, p7a `ede7ed2`, p9a `07aadef`, p9b `8349c62`, p9c `a2d9101`,
p9d `84cf417`, p9e `34553bd`, p9f `6235a0f`), integrated into
`feat/failover-p5-full` — none pushed, none merged to main (per the
2026-12-01 no-push order). Doc only — no code changes.

**Status key used throughout:**

- **Implemented** — the code does this in this worktree.
- **Partial** — part of the behavior exists; the rest is listed as a gap.
- **Planned** — named in the design or present as a branch name, but the
  code in this worktree does not do it yet. Nothing in this doc promises
  a planned item.

**Sources read for this doc** (all paths relative to the repo root):

- `server/agent/keyState.ts` — the unified persisted key-state store
  (`data/key-state.json`; state only, never key values)
- `server/router/keys.ts` — the router key pool (env + dashboard +
  synced-secrets pools) and selection
- `server/router/index.ts` — `routeChatCompletion`, per-model usage
- `server/agent/apiOrchestrator.ts` — the orchestrator pool
  (`selectBestKey`, `recordKeySuccess/Cooldown/RateLimit`, `testApiKey`)
- `server/agent/parallelBuild.ts` — parallel coders, distinct-key
  assignment, the coder cap
- `server/agent/usage.ts` — the per-turn usage ledger and its persisted form
- `server.ts` — `verifyNewSecretsKeys` / `verifyRouterKey` and the routes
  that call them
- `scripts/failover-proof.mts`, `scripts/failover-p5b-proof.mts`,
  `scripts/failover-p4a-proof.mts`, `scripts/failover-p4b-proof.mts`,
  `scripts/parallel-build-proof.mts`

**Identity rule (applies everywhere below):** a key's identity is
`(provider + SHA-256 fingerprint of the trimmed key value)`
(`keyState.ts: keyFingerprint`). The same value reached via the router
pool, the secrets pool, or an env list maps to ONE state entry, even
though each pool gives it a different id. Key values are never stored,
logged, or returned; status output may show only the 12-char fingerprint
prefix (`fingerprintPrefix`).

---

## 1. Per-project budgets — Implemented (orchestrator only), Partial overall

### 1.1 The budgets

Defined in `keyState.ts` as `DAILY_BUDGET_BY_PROVIDER` (Phase 3):

| Provider | Budget | Scope |
| --- | --- | --- |
| Gemini | 500 / day | **Per Google Cloud project** |
| Groq | 1,000 / day | Per org, shared across **all** keys |
| OpenRouter | 50 / day | Per account, shared across **all** keys |

The code's own comment says these are **published reference numbers,
not verified facts** — treat them as safe defaults, not measured limits.
All three are counted against the **Pacific day** (`America/Los_Angeles`,
`pacificDayString`, `dayBucket: 'YYYY-MM-DD'`); a stale bucket never
counts, so the budget resets when the Pacific day rolls over.

### 1.2 Project units (Gemini, Phase 5)

- A key carries an optional user-supplied label, `projectId`
  (`KeyConfig.projectId` in `apiOrchestrator.ts`,
  `KeyStateEntry.projectId` in `keyState.ts`).
- The project unit of a key is `projectUnitKey(entry)`
  (`keyState.ts`): `project:<id>` for a labelled key,
  `key:<fingerprint>` for an unlabeled key. **An unlabeled key is its
  own project unit** — unlabeled keys never share a budget.
- `projectUsesToday(provider, apiKey)` sums `usesToday` (current Pacific
  day only) across every key in the same unit. `isProjectOverDailyBudget`
  is Gemini-only and returns false for any other provider.

Label rules (`normalizeProjectId`, `server.ts`): text only, trimmed,
at most 64 chars, charset `[A-Za-z0-9_-]`. A blank or absent label means
"no label". An invalid label is rejected with a plain-words reason
(see §3).

How a label gets into the store: `loadSecrets` → `rehydrateKeyStats`
pushes a present label into the persisted store via `setProjectId`
(only when a label exists — it never deletes one on load), then rebuilds
the in-memory per-project uses map from the store
(`projectUsesMap`, keyed by project unit).

Router side (`server/router/keys.ts`, Phase 5 router half,
`389826a`): `RouterKey` gains an optional `projectId`, stored on the
dashboard entry in `data/router-keys.json`.
`addRouterKey(provider, key, projectId?)` persists the label and pushes
it into the unified store immediately via `setProjectId`, so the label
is live at once, not only after a restart. `doLoadKeys` pushes a
present dashboard label into the store on load the same way (never
deletes one). Env keys have no label. `listRouterKeys` also populates
`projectId` on each returned key from the `getKeyState` call it already
makes, so a label set through any pool shows on the `RouterKey`.

### 1.3 Where the budget is actually enforced

**Orchestrator (`selectBestKey`, `apiOrchestrator.ts`) — Implemented.**

- Gemini: a key is a candidate only when its **project unit** is under
  500 (`projectUsesTodayFor(projectUnitOf(k)) < budget`, line ~886).
  The map is rebuilt at every rehydrate and bumped by
  `recordKeySuccess`, so a success this turn is visible without waiting
  for the next rehydrate.
- Groq / OpenRouter: the **per-key** check applies
  (`isOverDailyBudget(provider, usesToday, dayBucket)`) — the project
  map is not consulted for them.

**Router (`listRouterKeys`, `server/router/keys.ts`) — Implemented,
per-project for Gemini (Phase 5 router half, `389826a`).**

- For **Gemini** the check is per **project**, not per key:
  `isProjectOverDailyBudget` (which sums via `projectUsesToday`) decides.
  Two Gemini keys in one project at 300 + 200 uses each are both dropped
  — the project total (500) is at budget even though neither key alone
  is. An unlabeled key is its own unit, so for Gemini the project check
  subsumes the per-key check. The same `getKeyState` call that drops
  401-disabled keys also supplies the label for the returned `RouterKey`.
- For **Groq / OpenRouter** the per-key check stays
  (`isKeyOverDailyBudget`): their quotas are shared org/account-wide,
  so project grouping does not apply, and the per-key check stops the
  worst case (one key hammered past the whole budget alone).
- The filter runs **before** the sort, so neither
  `routeChatCompletion`'s inner key loop nor `parallelBuild`'s key
  assignment can send on an over-budget key. A provider whose only keys
  are over budget reads as keyless there.

**All three budget helpers now have callers:** `isProjectOverDailyBudget`
is called by `listRouterKeys`; `projectUsesToday` is called by
`isProjectOverDailyBudget`; `isKeyOverDailyBudget` is called by
`listRouterKeys` (Groq/OpenRouter). The earlier state — these helpers
defined but uncalled, with enforcement only in the orchestrator's
in-memory map — ended with the router half of Phase 5.

### 1.4 The shared-budget limitation (Groq / OpenRouter)

The code is explicit about this (Phase 3 comment in `keyState.ts`):
Groq's 1,000/day and OpenRouter's 50/day are **shared across all keys**
of that provider, so a per-key `usesToday` check can only
**under-count** shared usage — two keys can each show 400 uses while
the org already spent 800. The per-key check stops the worst case (one
key hammered past the whole budget alone) and never claims to account
for the shared pool. True shared-budget accounting does not exist in
this worktree. Project labels are stored for Groq/OpenRouter keys too,
but they do not group them — the label is only shown/stored.

### 1.5 Pre-send, not post-hoc

Both enforcement points run **before** sending: the router filters in
`listRouterKeys`; the orchestrator filters in `selectBestKey`. A key at
budget is skipped, never attempted. Budget state survives restarts
(it lives in `data/key-state.json` and is rehydrated on load).

---

## 2. The no-key gate — Implemented

`hasAnyRouterKey()` (`server/router/keys.ts`) returns true when at least
one key is actually **selectable right now** — not merely configured:

- It calls `listRouterKeys(p)` for each provider (`gemini`, `groq`,
  `openrouter`) and returns true if any list is non-empty.
- `listRouterKeys` already drops **disabled** keys (401-disabled in the
  persisted store), **over-budget** keys (§1.3), and keys **leased to
  another holder** (§4), so the gate mirrors selection exactly.
- **Cooldown-parked keys still count** — they go live again when the
  park expires, and `routeChatCompletion` tries them.
- **Lease-aware (Phase 6):** `hasAnyRouterKey(leaseHolder?)` passes the
  holder through, so a parallel run holding every key still reads as
  keyed for its own calls and keyless for everyone else's.

Consequences:

- `routeChatCompletion` (`server/router/index.ts`) checks the gate first
  and throws the honest error when it fails: the Bengali message
  `NO_PROVIDER_KEYS_MESSAGE` ("কোনো API key বসানো হয়নি। Keys ট্যাবে
  Gemini, Groq বা OpenRouter-এর key বসান, তারপর আবার চেষ্টা করুন।")
  with code `NO_PROVIDER_KEYS_CODE` (`NO_PROVIDER_KEYS`). It never
  rotates through keyless providers and never offers a misleading
  "trying \<next model\>" error.
- The chain is built only from providers that have keys
  (`keyedProviders`, from `listRouterKeys`); a keyless provider's models
  are pre-filtered out.
- The embedded-router pseudo-key (`env-freellmapi`) is **not** a real
  provider key: `loadSecrets` includes it only when at least one real
  provider key exists anywhere (env lists, an external FreeLLMAPI key,
  or a persisted dashboard key with a real value). A keyless server
  honestly shows 0 keys.

Related: the orchestrator's `selectBestKey` returns `{ key: null,
reason: 'No active keys remaining to try.' }` when no candidate survives
its own filters (inactive, excluded, disabled, at-budget). That is a
separate, orchestrator-side gate — it is not `hasAnyRouterKey`.

---

## 3. Verify-on-save + 401 permanent disable — Implemented

### 3.1 Verify-on-save (Phase 4A)

Two entry points, both in `server.ts`, both defaulting to `testApiKey`
as the verify function:

- **Secrets sync — `POST /api/secrets`** via `verifyNewSecretsKeys`:
  only key **values not already in the pool** are verified. The known
  set is built from `loadSecrets()` (which returns env-seeded keys too,
  so those are never re-verified). Empty values pass through unverified,
  exactly as before. The project label is normalized **before**
  anything else — an invalid label is rejected even for a key already
  in the pool, and a valid label is stored trimmed.
- **Router dashboard — `POST /api/router/keys`** via `verifyRouterKey`:
  a key that fails verification is rejected with HTTP 400 and the
  plain-words `UNVERIFIED_KEY_MESSAGE`
  ("Could not verify this key — check the key and try again.") and never
  enters the pool.

Rules shared by both paths:

- A failed verify is a **rejection, not a crash**: one bad key never
  fails the whole sync (`POST /api/secrets` saves the accepted keys and
  reports the rejected ones).
- A verify function that **throws** (network down, provider
  unreachable) is a rejection too.
- **Provider error text is never forwarded**: `testApiKey` returns raw
  provider messages on failure, and those can contain key material,
  account ids, or internal detail — the routes only ever surface the
  plain-words reason.

What `testApiKey` (`apiOrchestrator.ts`) actually does:

- **Gemini:** a real `generateContent` call ("Hi. Reply with only one
  word: OK") via the `@google/genai` SDK, 30 s timeout. Keys starting
  `AQ.` get a Vertex AI Express Mode retry (`vertexai: true`) before
  failing. A 401 `ACCESS_TOKEN_TYPE_UNSUPPORTED` returns a Bengali
  diagnosis (wrong "API restrictions" in Cloud Console, or a revoked
  key).
- **OpenRouter / Groq / Cerebras / Mistral / Grok / custom /
  freellmapi:** a real OpenAI-compatible `chat/completions` call
  (`max_tokens: 10`, same prompt), 30 s timeout.
- Unknown provider → `{ success: false, message: 'Unknown provider: …' }`.

### 3.2 401 → permanent disable (Phases 4A / 4B)

A 401 means the key itself is invalid — it is **disabled, not parked**.
Two layers:

1. **Store level** — `recordKeyFailure` (`keyState.ts`) with status 401
   parks 24 h as status `'limited'` with
   `lastError = 'Invalid API key — check the key'`
   (`INVALID_KEY_MESSAGE`). On its own this is a 24 h park, not a
   disable.
2. **Caller level (the permanent part)** — both callers record the
   failure first (counters + `lastUsedAt` for prune accounting), then
   call `disableKey(provider, apiKey, INVALID_KEY_MESSAGE)`:
   - **Router** (`recordRouterKeyFailure`, `server/router/keys.ts`):
     router-pool keys get a 30-day in-memory park + `invalidKey = true`
     (reported as `limited`); secrets-pool keys get the same via the
     `secretsCooldownUntil` / `secretsInvalidKey` maps. Either way the
     persisted status becomes `'disabled'`, which is what
     `listRouterKeys` drops on — and it survives restarts.
   - **Orchestrator** (`recordKeyCooldown` with `status === 401`,
     `apiOrchestrator.ts`): sets `stats.disabled = true` in memory and
     persists the disable. A later success does **not** re-enable it
     (`recordKeySuccess` deliberately leaves a `'disabled'` entry
     disabled).

Other statuses are unchanged by this: **403 stays a 60 s cooldown**;
429 follows the §1/§4 park rules (RPD → midnight Pacific, RPM/TPM →
`max(65, Retry-After)` seconds); anything else → 60 s cooldown.

### 3.3 The way back

- **Successful `testApiKey`** re-enables a disabled key via
  `reenableIfDisabled` (`keyState.ts`) — **only** when it is currently
  disabled. A live key, a parked key, or a never-recorded key is
  untouched: no entry is created and nothing is written. This is the
  recovery path for a 401 that was transient (e.g. the user fixed the
  key). Note the tested value is used (the quote-stripped `cleanKey`
  for Gemini).
- **Manual `enableKey`** (`keyState.ts`) re-enables and clears the park.
- **A normal turn success does not re-enable.** This is deliberate and
  stated in both `keyState.ts` and `apiOrchestrator.ts`.

One nuance: a router success clears the **in-memory** invalid flag
(`recordRouterKeySuccess` clears `invalidKey` / `secretsInvalidKey`),
but the persisted `'disabled'` status is what `listRouterKeys` drops
on — only `enableKey` / a successful `testApiKey` clears that.

---

## 4. Key leasing — Implemented (contract + wired callers)

Implemented in `keyState.ts` (Phase 6, commit `69437fd`):

- **Shape:** `KeyLease { holder: string; expiresAt: number }`, stored
  on the `KeyStateEntry` as `lease` and persisted in
  `data/key-state.json` alongside the rest of the key state — so a lease
  survives a restart, and a crashed coder's lease expires by TTL instead
  of needing cleanup.
- **TTL:** `KEY_LEASE_TTL_MS = 10 * 60 * 1000` (10 minutes). The comment
  notes a coder step times out at 90 s, so 10 minutes covers retries.
  `leaseKey` accepts an explicit `ttlMs` (minimum 1 s) but the default
  is the 10-minute constant.
- **Acquire — `leaseKey(provider, apiKey, holder, ttlMs?)`:**
  returns `false` when a **live** lease is held by another holder;
  returns `true` and (re)sets the lease when the key is unleased, the
  lease expired, or the same holder refreshes it.
- **Release — `releaseKey(provider, apiKey, holder)`:** only the holder
  may release. Another holder's release is a no-op, as is releasing a
  key with no lease.
- **Read — `getKeyLease(provider, apiKey)`:** returns the live lease or
  `null` when unleased / expired. An expired lease is no lease at all
  (`liveLease` checks `expiresAt <= now`).

**Callers (Phase 6, `1924aa5` + `674201c` / `a4c0a5c`):**

- **Router — `listRouterKeys(provider, { leaseHolder })`** drops keys
  with a live lease held by another holder (or by anyone, when no
  holder is given). A key leased to the given holder stays: it is the
  caller's own reservation — without this, a run holding every key
  would read as keyless and fail its own calls. `hasAnyRouterKey`
  and all three `routeChatCompletion` key-list sites pass
  `req.leaseHolder` through. A pin leased to another holder never
  reaches the key list, so it falls through to the next key with no
  separate pin-path change.
- **Parallel build — `parallelBuild.ts`:** `assignDistinctKeys` leases
  what it assigns (skipping keys leased to another holder) under one
  holder per run (`parallelBuildLeaseHolder(sessionId?)` →
  `parallel-build:<sessionId>`); `runParallelCoders` leases each
  coder's key before the try and releases all of them in a `finally`
  (`Promise.allSettled`), so a throwing coder cannot strand a lease;
  `tryRunParallelBuild` releases on the never-starts path
  (`keys.length < 2`). The holder is threaded
  `CoderFn` opts → `defaultCoderFn` → `chatOnce` (`ChatOnceOptions.leaseHolder`)
  → `routeChatCompletion` (`RouterChatRequest.leaseHolder`), so a
  coder's own leased key stays selectable for its pinned calls.
- The "two parallel coders never share a key" guarantee now rests on
  **leases + distinct-key assignment + pinning**, not on assignment
  alone. Proof: `scripts/failover-p6a-proof.mts` (12, contract),
  `scripts/failover-p6b-proof.mts` (6, router exclusion + pin
  fallthrough), `scripts/failover-p6c-proof.mts` (5, build leases +
  cap).

---

## 5. Attribution — Implemented (per-model + per-key + per-step)

### 5.1 What exists

**Router (`server/router/index.ts`, Phase 7 `ede7ed2`):**

- Usage is tracked **per model**: `routerUsageSummary()` returns
  `byModel: [{ model, requests, promptTokens, completionTokens,
  totalTokens }]`, persisted to `data/router-usage.json`
  (debounced 5 s save). Streaming responses meter real usage from the
  final SSE usage chunk (OpenAI `usage` or Gemini `usageMetadata`
  shape); when the provider sends no usage, tokens are estimated at
  ~1 token / 4 chars and never recorded as (0, 0). Cost is always
  `$0` (free tiers only).
- **Per-key (Phase 7):** `router-usage.json` gains a top-level `byKey:
  Record<string, { requests: number; lastUsedAt: number }>` keyed by
  the serving key's 12-char fingerprint prefix (`fingerprintPrefix` —
  never a key value or a full fingerprint). `recordUsage` takes an
  optional `keyPrefix`, threaded through `meterStreamUsage` and both
  the stream and non-stream paths in `routeChatCompletion`. `loadUsage`
  is backward-compatible: a legacy file without `byKey` loads with an
  empty map and gains it after the next turn, per-model data untouched.
- Each served call returns its key: `RoutedResult { response, model,
  provider, keyName }`, where `keyName` is the key's **display name**
  (e.g. `gemini key 1 (env)`), and the HTTP mount sets the
  `X-Served-Key: <keyName>` response header (alongside `X-Served-Model`
  and `X-Served-Provider`).

**Orchestrator usage ledger (`server/agent/usage.ts` +
`apiOrchestrator.ts`):**

- `UsageStep` has an optional `keyName?: string` field, and the
  main-agent loops populate it (`keyName: trackedKey?.name` /
  `keyName: key.name` in `addLlmStep` calls in `apiOrchestrator.ts`).
  Steps are also tagged by `agent` (`planner` / `coder` / `reviewer` /
  `tester` / `parallel-coder` / `main` / `vision`), `model`,
  `provider`, and cost `tier`.
- Per-turn totals aggregate by tier and by agent
  (`usageTotals().byAgent`, zero-filled — `tester` stays 0 because it
  makes no model calls by construction). Turns are kept in memory (last
  20 per session) and persisted to `data/agent-usage.json` (max 200
  turns) for the Dashboard Usage tab (`agentUsageSummary()`).

**Parallel coders (`parallelBuild.ts`, Phase 6/7 `674201c`):**

- Each part result carries `keyId` + `provider` + `model`
  (`ParallelCoderPartResult`), so a finished run says which key id
  served which part.
- The usage-ledger step per coder is recorded with agent
  `'parallel-coder'`, the model, and a note
  (`parallel coder i/n — <part title>`), using provider-reported usage
  when present and a character-count estimate (labelled `estimated`)
  otherwise. A rejected call reports nothing — never invented.
- The ledger step carries `keyName: keys[i].id` — the pool key id
  pinned per coder — so the key is in the usage ledger itself, not
  only recoverable from the sibling part result.

### 5.2 What does NOT exist — gaps

- **`keyName` does not survive persistence.** `persistTurnUsage`
  (`usage.ts`) maps each step to `{ agent, kind, model, provider,
  requests, promptTokens, completionTokens, estimated, note }` —
  `keyName` is dropped, so the on-disk per-agent history
  (`data/agent-usage.json`) has no per-key attribution even for the
  main-agent steps that carry it in memory.
- `UsageStep.keyName` holds a **display name**, not a fingerprint —
  even where it is populated, it is not a stable key identity (names
  like `gemini key 1 (env)` are positional). The router-side `byKey`
  (fingerprint prefix) is the stable per-key identity; the ledger's
  `keyName` is the human-readable one.

---

## 6. Cap of 4 parallel coders — Implemented

`PARALLEL_CODERS_MAX` (`parallelBuild.ts`):

```ts
export const PARALLEL_CODERS_MAX: number = (() => {
  const n = Number.parseInt(process.env.PARALLEL_CODERS_MAX || '4', 10);
  if (!Number.isFinite(n)) return 4;
  return Math.min(8, Math.max(1, n));
})();
```

- **Default 4, tunable via the `PARALLEL_CODERS_MAX` env var, clamped
  to 1..8.** A non-numeric value falls back to 4.
- The cap bounds **both** sides: `splitPlanIntoParts(planText,
  maxParts = PARALLEL_CODERS_MAX)` caps the number of parts (extras are
  merged into the last part so every file stays covered), and
  `runParallelCoders` runs `n = min(parts.length, keys.length)`
  workers concurrently via `Promise.allSettled`.
- **Fail-soft below the cap:** `tryRunParallelBuild` returns `null`
  (serial path) when the plan splits into fewer than 2 parts or fewer
  than 2 distinct keys are available; `runParallelCoders` returns
  `ran: false` when `n < 2`. Fewer keys than parts trims the parts and
  folds the dropped parts' files into the last kept part.
- **Per-worker limits:** `PARALLEL_CODER_MAX_TOKENS = 8000` output cap,
  `PARALLEL_CODER_TIMEOUT_MS = 90000` (90 s) call timeout, and workers
  run on the **cheap chain only** (`cheapChain()` — never Hydrogen;
  coding turns reserve Hydrogen for planning/review).
- **Key pinning:** each worker's calls go through `chatOnce` with
  `pinKeyId` set to its assigned key; the router tries the pinned key
  **first** for models of its provider, then the rest in normal order
  (deduped). A 429 on the pinned key still rotates to the next key,
  same model — the pin only sets the first key tried, it does not lock
  the worker to one key.
- **Key pin — fingerprint identity (follow-up, 2026-12-01):** the id
  pin alone could not prove the leased key is the key used: pool ids
  are positional for env keys (`gemini-env-1` in the router vs
  `env-gemini-1` in the orchestrator for the SAME value), so an id pin
  can never match across pools. The pin is now also carried as the
  key's SHA-256 fingerprint (`pinKeyFingerprint`, the store's own key
  identity) — `chatOnce` → router, and the parallel coders pass both
  the id and the fingerprint of their leased key. The router matches
  the fingerprint first, the id second. The HTTP mount
  (`POST /v1/chat/completions`) also forwards `pinKeyId` /
  `pinKeyFingerprint` / `leaseHolder` from the body now — before this,
  no HTTP caller could pin at all. Proof:
  `scripts/failover-keypin-proof.mts` (6: fingerprint served first,
  orchestrator id falls through, own-holder pin served / foreign
  never served, HTTP mount forwards the pin, end-to-end leased keys
  are the keys the coders' calls use).
- **Leasing (Phase 6, `674201c` / `a4c0a5c`):** `assignDistinctKeys`
  leases what it assigns under one holder per run
  (`parallel-build:<sessionId>`, via `parallelBuildLeaseHolder`);
  `runParallelCoders` leases each coder's key before the try and
  releases all leases in a `finally`, so a throwing coder cannot
  strand a lease; the holder is threaded to each coder call
  (`CoderFn` opts `leaseHolder` → `defaultCoderFn` → `chatOnce` →
  router, §4), so a coder's own leased key stays selectable for its
  pinned calls while every other leased key reads as reserved.
- **Distinct-project assignment (Phase 5, `389826a`):**
  `assignDistinctKeys` prefers **distinct Gemini project units**
  (`routerKeyUnit`: `project:<id>` for a labelled key,
  `key:<fingerprint>` for an unlabeled key) — two keys in one Google
  Cloud project share one 500/day budget, so giving two workers keys
  from the same project burns the same budget twice. A Gemini key whose
  unit is already assigned is skipped while another key in that
  provider's list still has a fresh unit; when no fresh unit is left,
  the same-unit key is taken as a fallback (parallel on a shared project
  still beats going serial). Groq and OpenRouter are unaffected — their
  quotas are shared across all keys, so the rule is Gemini-only. An
  unlabeled key is its own unit, so unlabeled keys never block each
  other.
- **Run-once guard:** a parallel build runs at most once per turn
  (`hasParallelBuildRun` / `markParallelBuildDone`, cleared at turn
  start).
- File sets are **disjoint** by construction (deduped across parts, first
  part wins), so no two workers ever write the same file; the merge is
  deterministic in part order. A worker that fails only fails its own
  files — the main agent finishes those.

---

## 7. Proof harnesses — which harness proves what

All harnesses use stubs/fakes only: fake keys, stubbed `fetch`, no
network, no real API keys. Each backs up the real `data/key-state.json`
(and `.secrets.json` / `.nexus_sticky_key.json` where it touches them)
and restores it afterwards.

| Behavior | Harness | Checks |
| --- | --- | --- |
| Router failover (same-model key rotation, drop to next model), HTTP-date `Retry-After`, key-state store (success/401/RPD/RPM, corrupt-file handling, one entry per value), Phase 3 daily budgets (both paths, edge 499→500, rollover, restart), no-key gate (§2) | `scripts/failover-proof.mts` — `npx tsx scripts/failover-proof.mts` | **37** (34 at the Phase 4 gate fix + 3 Phase 5 router-half tests 24–26) |
| Phase 5 project budgets: shared-project skip (300+200), unlabeled independence, `saveSecrets`/`loadSecrets` label round-trip, rehydrate-from-disk project map, success-bump without rehydrate, label validation | `scripts/failover-p5b-proof.mts` — `npx tsx scripts/failover-p5b-proof.mts` | **9** (8 `ok('…')` + 1 standalone `passed++`) |
| Verify-on-save (§3.1) + router-side 401 disable (§3.2) | `scripts/failover-p4a-proof.mts` | 6 numbered items in its header (verify helpers, `verifyRouterKey`, bulk sync, router 401 disable incl. secrets-pool keys, 429-does-not-disable) |
| Orchestrator-side 401 disable + re-enable on successful test + normal-success-does-not-re-enable | `scripts/failover-p4b-proof.mts` | 5 numbered items in its header |
| Parallel build: plan splitting, distinct-key assignment, real time-overlap, per-part merge, fail-soft, router key pinning (§6) | `scripts/parallel-build-proof.mts` | **16** (15 + 1 integration test: assignment leases visible to the holder, hidden without one, released after) |
| Key pin by fingerprint + HTTP forwarding: fingerprint served first, orchestrator id falls through, own-holder pin served / foreign never served, HTTP mount forwards the pin, end-to-end leased keys are the keys the coders' calls use | `scripts/failover-keypin-proof.mts` | **6** |
| Lease contract: acquire / second-holder blocked / refresh / release / foreign-release no-op / expiry / restart survival / TTL | `scripts/failover-p6a-proof.mts` | **12** |
| Router lease exclusion + holder threading: exclusion, own-holder keep, expired lease kept, pin fallthrough, pin own-holder served first, gate respects holder | `scripts/failover-p6b-proof.mts` | **6** |
| Parallel-build leases + ledger keyName + cap: leases held during the run and released after (incl. throwing coder), keyName on ledger steps, cap default 4 / env 1..8 | `scripts/failover-p6c-proof.mts` | **5** |
| Router byKey attribution: per-prefix entries, legacy file gains byKey | `scripts/failover-p7b-proof.mts` | **5** |
| Phase 9 forced-429 rotation: 429 parks ~65 s as cooldown/rpm (not disabled), next call goes straight to key 2, park survives | `scripts/failover-p9a-proof.mts` | **6** |
| Phase 9 RPD park: cooldown/rpd with midnight-Pacific reset, both paths skip the parked key, park survives restart | `scripts/failover-p9b-proof.mts` | **9** |
| Phase 9 lease exclusivity: leased key unselectable, release restores it, pinned route serves again | `scripts/failover-p9c-proof.mts` | **7** (4/7 on its own base — the 3 lease-exclusion checks needed the p6b/p6c behaviour; green at integration) |
| Phase 9 router budget-skip: boundary 499 serves, 300+200 both skipped, route serves via the other-project key, unlabeled 500 skipped, keyless throws NO_PROVIDER_KEYS | `scripts/failover-p9d-proof.mts` | **5** |
| Phase 9 attribution: ledger keyName stored; byKey per serving prefix; legacy file gains byKey | `scripts/failover-p9e-proof.mts` | **3** (1/3 on its own base — the 2 byKey checks needed the Phase 7 work; green at integration) |
| Phase 9 RPM/TPM cooldown: Retry-After 30 parks ~65 s (65 s floor), clamped key stays in the pool | `scripts/failover-p9f-proof.mts` | **11** |
| Planner single cheap call (not failover, listed to avoid confusion) | `scripts/step9-omo-proof.mts` | 5 numbered items; proves the `omo_coordinate` planner call, not key behavior |

**Open items (research, not code):**

- **Flash-Lite RPM 15 vs 10 — closed as "15 better-evidenced, not
  officially confirmed".** Google's live rate-limits page publishes no
  per-model interactive RPM for Flash-Lite (checked 2026-12-01); the
  15 RPM / 250K TPM / 500 RPD triple for 3.1/3.5 Flash-Lite rests on
  dated third-party 429-probe readings (latest 21 Nov 2026), while 10
  is claimed by one source (updated 18 Nov 2026) and is also the
  verified figure for a *different* model (`gemini-2.5-flash-lite`, a
  live confound). The codebase keeps its `rpmLimit: 0` + fallback-15
  design (a client-side throttle, not the real cap) — hard-coding
  either number would overstate what is verifiable. Settle it
  definitively from the user's own AI Studio rate-limit page or a
  429 `QuotaFailure` detail.
- **GitHub Models `gpt-4o` — closed as EXCLUDED.** GitHub Models was
  fully retired 30 July 2026 (playground, catalog, inference API, BYOK
  gone); its successor (Microsoft Foundry Models) needs an Azure
  subscription with a card, which breaches the free-only rule. No
  model-ID decision needed. Follow-up (not done): the repo's `custom`
  provider preset still points at the retired endpoint
  (`src/lib/secretsManager.ts:111,115`,
  `server/agent/apiOrchestrator.ts:325,469`,
  `https://models.inference.ai.azure.com`, default `gpt-4o-mini`) — it
  will fail for anyone who selects it.

---

## 8. Known gaps / planned work (summary)

1. **No shared-budget accounting for Groq / OpenRouter** (§1.4).
   Per-key checks under-count org/account-wide usage by design.
2. **`keyName` does not survive persistence** (§5.2).
   `persistTurnUsage` drops it from the on-disk per-agent history.
3. **Budget numbers are reference values, not measured limits** (§1.1)
   — Gemini 500, Groq 1,000, OpenRouter 50 per day, per the code's own
   comment. Flash-Lite RPM 15 vs 10 is unresolved at the official level
   (§7).
4. **The `custom` provider preset still points at retired GitHub
   Models** (§7) — `models.inference.ai.azure.com` / `gpt-4o-mini`
   will fail for anyone who selects it.
5. **Integration is DONE and verified:** all piece branches are merged
   into `feat/failover-p5-full` (head `7c75ac0` + integration fixes) and
   every harness is green there (failover-proof 37, p5b 9,
   parallel-build-proof 16, p6a 12, p6b 6, p6c 5, p7b 5, p9a 6, p9b 9,
   p9c 7, p9d 5, p9e 3, p9f 11; tsc 0; build clean; eslint delta 0).
   Nothing is pushed or merged to main until the user's push-together
   signal. Two integration interactions were found and fixed in the
   proof harnesses (no production change): a direct `assignDistinctKeys`
   caller must release its leases (or share the run holder), and the
   p9e drill had to wait out the 5 s debounced usage save and use the
   real top-level usage-file shape.

---

## Appendix — file / symbol index

- `server/agent/keyState.ts` — `DAILY_BUDGET_BY_PROVIDER`,
  `dailyBudgetFor`, `isOverDailyBudget`, `isKeyOverDailyBudget`,
  `projectUnitKey`, `projectUsesToday`, `isProjectOverDailyBudget`,
  `setProjectId` / `getProjectId`, `recordKeySuccess` /
  `recordKeyFailure` / `recordKeyCooldown`, `disableKey` /
  `enableKey` / `reenableIfDisabled`, `KEY_LEASE_TTL_MS`,
  `leaseKey` / `releaseKey` / `getKeyLease`, `keyFingerprint` /
  `fingerprintPrefix`, `pacificDayString`, `INVALID_KEY_MESSAGE`,
  `DAILY_LIMIT_MESSAGE`, `pruneKeyStates`,
  `resetKeyStateCacheForTests`
- `server/router/keys.ts` — `hasAnyRouterKey(leaseHolder?)`,
  `listRouterKeys(provider, { leaseHolder })`,
  `recordRouterKeyFailure`, `recordRouterKeySuccess`,
  `routerKeyStatus`, `NO_PROVIDER_KEYS_MESSAGE` /
  `NO_PROVIDER_KEYS_CODE`, `addRouterKey` / `removeRouterKey`
- `server/router/index.ts` — `routeChatCompletion`,
  `routerUsageSummary` (per-model `byModel` + per-key `byKey`),
  `recordUsage(keyPrefix?)`, `meterStreamUsage`,
  `parseSseUsageChunk`, `RoutedResult.keyName`, `X-Served-Key`
- `server/agent/apiOrchestrator.ts` — `selectBestKey`,
  `recordKeySuccess` / `recordKeyCooldown` / `recordKeyRateLimit`,
  `rehydrateKeyStats`, `projectUsesMap`, `testApiKey`,
  `loadSecrets` / `saveSecrets`, `getKeyPoolStatus`, `KeyConfig.projectId`
- `server/agent/parallelBuild.ts` — `PARALLEL_CODERS_MAX`,
  `PARALLEL_CODER_MAX_TOKENS`, `PARALLEL_CODER_TIMEOUT_MS`,
  `assignDistinctKeys` (leases), `splitPlanIntoParts`,
  `runParallelCoders` (leases + finally-release + ledger `keyName`),
  `tryRunParallelBuild`, `parallelBuildLeaseHolder`,
  `ParallelCoderPartResult` (`keyId` / `provider`),
  `pinKeyId` + `leaseHolder` via `chatOnce`
- `server/agent/llmClient.ts` — `ChatOnceOptions.leaseHolder`
- `server/router/providers.ts` — `RouterChatRequest.leaseHolder`
- `server/agent/usage.ts` — `UsageStep.keyName`, `AgentName`
  (incl. `parallel-coder`), `usageTotals().byAgent`,
  `agentUsageSummary`, `persistTurnUsage`
  (drops `keyName`), `AGENT_USAGE_MAX_TURNS = 200`
- `server.ts` — `verifyNewSecretsKeys`, `verifyRouterKey`,
  `normalizeProjectId`, `UNVERIFIED_KEY_MESSAGE`,
  `POST /api/secrets`, `POST /api/router/keys`
