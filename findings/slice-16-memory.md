> **HISTORICAL (2026-12-02 audit)** — most findings here are long fixed; do not read as current truth. Current audit state lives in the pass reports.

# Slice 16 — Memory + persona audit (READ-ONLY)

## Summary (3 lines)
- Files read (15): `server/agent/durableMemory.ts`, `persona.ts`, `perChatMemory.ts`, `memory.ts`, `handoff.ts`, `perChatMemoryRoutes.ts`, `memoryRoutes.ts`, `personaRoutes.ts`, `handoffRoutes.ts`, `sessionOwnership.ts`, `cloudMirror.ts`, `historyWindow.ts`, `__tests__/test-per-chat-memory.ts`, `__tests__/test-s18-isolation.ts` (lines 1–120), `server.ts` (lines 1–80 only).
- Findings: Critical 0, High 2, Medium 4, Low 7. No regression found against the 4x final audit (main `c082c98`); both Highs are gaps the audit wave did not cover (sync is owner-route-gated but the sync functions themselves are owner-unfiltered, and the sync-down merge is wholesale-replace, not merge).
- Line numbers: pinned by paging for `durableMemory.ts` sync functions; all other line numbers are approximate (`~`) because the read tool returns no line numbers and `exec`/`git`/`grep` were forbidden by this task's security constraint. Function names are exact in every case.

## Verified sound (no finding)
- **Per-chat recall isolation, module level**: `perChatMemory.ts:loadPerChatMemory` reads only the named conversation's local file (`data/chats/<id>.memory.json`) and its single cloud doc (`conversations/<id>/chatMemory/memory`); there is no list-all / cross-chat read in the recall path, and `__tests__/test-per-chat-memory.ts` asserts A↔B non-leak both ways. Routes (`perChatMemoryRoutes.ts` GET/POST) gate both read and record through `ensureSessionAccess` (foreign id → 403, unclaimed id → first-use claim). Status route registers before `/:conversationId`, so `status` is not swallowed as an id.
- **Shared vs per-chat layers not conflated**: shared layer = `durableMemory.ts` (identity/facts/goals) + `persona.ts`; per-chat layer = `perChatMemory.ts` (summary/decisions/workDone/openItems) with separate local files and separate Firestore docs. Separate prompt blocks (`buildBasePrompt` vs `buildPerChatMemoryBlock`).
- **LWW by `updatedAtMs`**: `mergeByUpdatedAtMs`, `writeCloudMemory` guard, `savePerChatMemory` guard, `writeIdentityDoc` stale-reject, `syncDown`/`syncUp` conversation guards, `continueInSite` newer-or-equal-keeps-local.
- **Caps on the write path**: `recordChatTurn` slices decisions 50 / workDone 50 / openItems 20 (`perChatMemory.ts`, `MAX_DECISIONS`/`MAX_WORK_DONE`/`MAX_OPEN_ITEMS`); tests assert the 50-decision cap.
- **Local fallback per-session / owner-scoped**: `memoryFileFor` (`memory-<pairing>.md`), `personaFileFor` (`persona-<pairing>.md`), per-chat `*.memory.json` per conversation id; owner's seed facts are never copied into a second pairing's file.
- **`nexus_users/{uid}` doc itself never written**: every Firestore ref is a subcollection (`identity/shared`, `facts`, `conversations`, `conversations/<id>/chatMemory/memory`).
- **Sync failures degrade gracefully**: every cloud function in `durableMemory.ts`, `perChatMemory.ts`, `persona.ts`, `handoff.ts` is try/catch best-effort returning safe empties; no turn fails on a cloud error.
- **M1 persona sharing — CARRIED, not a regression**: persona is per-pairing (`persona.ts:personaFileFor`, `loadPersonaWithSource` returns local-only for non-legacy, `savePersona` mirrors to the cloud identity doc for the legacy owner only). Verified unchanged in intent; see Medium M1 for a separate LWW hole inside the merge itself.

## High

### H1 — `syncUp()` uploads every pairing's chats to the owner's Firestore
- **Location**: `server/agent/durableMemory.ts:801` (`syncUp`), `~828` (`const localChats = await listLocalChats();`)
- **What breaks**: `listLocalChats()` is unfiltered — it returns all pairings' `data/chats/*.json`. `syncUp` then upserts each chat's title and every message into the owner's `nexus_users/{uid}/conversations` (and their messages). Facts are safe (they come from the owner's `memory.md` only), but conversations are not. The only guard is the route layer: `memoryRoutes.ts` POST `/api/memory/sync` rejects non-owners via `isOwnerRequest`. So one owner click on Sync exfiltrates a second pairing's private chats into the owner's cloud, where they then appear in the owner's phone app and are re-downloaded by `syncDown` / listed by handoff. This breaks the S18 isolation promise at the exact boundary it was built to hold.
- **Fix**: thread `ownerKey` into `syncUp`/`syncDown` and filter `listLocalChats()` by `getSessionOwner(chat.id)` (owner/legacy only) before any cloud write; add a test that seeds a second pairing's chat, runs `syncUp` as the owner, and asserts zero of its messages reach the cloud mock. Defence in depth: make the route pass its already-computed owner key rather than relying on the route gate alone.
- **Regression?** No — not a reintroduction of a 4x-audit finding; the audit fixed route-level ownership, but `syncUp` itself was never owner-filtered.

### H2 — `syncDown()` wholesale-replaces the local chat, discarding unsynced local turns
- **Location**: `server/agent/durableMemory.ts:746` (`syncDown`), `~770–780` (`kept = cloudMessages.slice(-500)` then `messages: kept.map(cloudToLocalMessage)` + `writeLocalChat(chat)`)
- **What breaks**: when the cloud conversation is strictly newer, the local message list is replaced wholesale with the cloud's messages. The route runs down-then-up (`memoryRoutes.ts`: `syncDown()` before `syncUp()`), so site turns written since the last sync and not yet uploaded are permanently lost whenever the cloud row is newer for any reason (e.g. a phone title edit or a phone turn). The file's own merge helper `upsertMessagesById` (defined for exactly this union-by-id merge) is never used by `syncDown`. User-visible impact: chat history silently loses turns after a sync; nothing in the sync result reports dropped local messages.
- **Fix**: run `syncUp` before `syncDown`, or (better) merge messages by derived id — union of local + cloud messages sorted by `createdAtMs`, capped at 500 newest — instead of wholesale replace; count and report any local-only messages preserved vs dropped.
- **Regression?** No — the wholesale-replace behaviour is documented in the function's own comment ("a newer cloud conversation replaces the local message list wholesale"), so it is a design gap, not a reintroduced audit bug.

## Medium

### M1 — Persona field-level fallback defeats whole-doc last-writer-wins
- **Location**: `server/agent/persona.ts:~pickField` + `loadPersonaWithSource` (cloud-wins branch)
- **What breaks**: when the cloud doc wins (`cloudUpdatedAtMs > local.updatedAtMs`), each field is merged with `pickField(winner, loser)` — a blank cloud field falls back to the stale local value. So a user who clears `memoryText`/`characterText`/`identityText` in the app has it silently resurrected by the site: the merged snapshot is written back to the local persona file, and the next `savePersona` pushes the resurrected text to the cloud via `writeIdentityDoc`, un-clearing it everywhere. Whole-doc LWW is the stated rule; this is field-level LWW with a blank-means-lose exception.
- **Fix**: when the cloud wins, use cloud values verbatim (blank = intentionally cleared); only fall back to local when the cloud field is absent/undefined, not when it is an empty string. Or track per-field `updatedAtMs` if true field-level merge is wanted.
- **Regression?** No.

### M2 — Per-chat memory has no owner stamp; isolation rests only on the route layer
- **Location**: `server/agent/perChatMemory.ts:~memoryRef`, `~loadPerChatMemory`, `~recordChatTurn`, `~savePerChatMemory` (none takes an `ownerKey`)
- **What breaks**: the local file name and the cloud doc are keyed by conversation id alone — no pairing/owner is recorded in the record or checked on load/save. The routes are correctly gated (`ensureSessionAccess`), and session ids are now unguessable UUIDs, so there is no live leak through the routes today. But any internal caller (the chat pipeline's recall/record calls — wiring could not be verified, see "Could not verify") that passes a raw session id bypasses isolation entirely, and any future route that forgets the check leaks silently. The shared-memory layer stamps `pairing` on facts; the per-chat layer has no equivalent.
- **Fix**: thread `ownerKey` through `loadPerChatMemory`/`recordChatTurn`/`savePerChatMemory` and assert `ensureSessionAccess` (or `getSessionOwner`) inside them, failing closed; optionally stamp `pairing` into the stored record and verify it on load.
- **Regression?** No.

### M3 — Read-modify-write races can silently drop per-chat entries
- **Location**: `server/agent/perChatMemory.ts:~recordChatTurn` (load → modify → `savePerChatMemory`) and `~writeCloudMemory` (re-read then conditional `set`); same shape in `durableMemory.ts:writeIdentityDoc`
- **What breaks**: two concurrent `recordChatTurn` calls for one chat both load the same base record, append different work/decisions, and the second save overwrites the first's entries (the `updatedAtMs` guard only rejects strictly-stale saves, and both saves are newer than the base). Turns are normally sequential per chat, so likelihood is low, but parallel-agent paths record turns for the same conversation, and the loss is silent.
- **Fix**: serialise per-conversation-id with an in-process mutex/queue around load→modify→save, or re-read and re-apply the append at save time.
- **Regression?** No.

### M4 — `continueInSite` silently overwrites local-only turns when the cloud is newer
- **Location**: `server/agent/handoff.ts:~continueInSite` (same-id + cloud-newer branch falls through to `writeLocalChat` with cloud messages only)
- **What breaks**: same wholesale-replace shape as H2, but triggered by an explicit user action (continue a cloud conversation). Local turns that were never synced up are discarded without warning, count, or backup. The 409 guard protects a *different* session id, not the same-id overwrite.
- **Fix**: merge messages by id (union, sorted) instead of replacing, or return the counts of local-only messages that would be dropped and require an explicit overwrite confirmation.
- **Regression?** No — documented behaviour ("cloud is newer: fall through and overwrite"), but the silent data loss was not called out.

## Low

### L1 — Caps are enforced on write but not on read
- **Location**: `server/agent/perChatMemory.ts:~toPerChatMemory`, `~writeCloudMemory`, `~buildPerChatMemoryBlock`
- **What breaks**: `toPerChatMemory` (used for both local and cloud loads) never slices decisions/workDone/openItems, and `writeCloudMemory` does not cap before `set`. A tampered local file or an oversized cloud record (e.g. written by the app) flows uncapped into `buildPerChatMemoryBlock` and into the model prompt — unbounded prompt bloat / token cost until the next `recordChatTurn` re-caps it.
- **Fix**: slice to `MAX_DECISIONS`/`MAX_WORK_DONE`/`MAX_OPEN_ITEMS` in `toPerChatMemory` (newest first, matching the write path).
- **Regression?** No.

### L2 — `GET /api/chat-memory/status` leaks cross-pairing counts
- **Location**: `server/agent/perChatMemoryRoutes.ts:~status handler` + `server/agent/perChatMemory.ts:~getPerChatMemoryStatus` (takes no `ownerKey`)
- **What breaks**: the status handler has no ownership check, and the status counts `listLocalMemoryFiles()` (all pairings' `.memory.json` files) plus the owner's cloud conversation count (`Math.max(local, cloud)`). A non-owner pairing learns how many chats-with-memory exist server-wide and (via the cloud component) the owner's count. Counts only, no content — but the shared-memory status (`getStatus`) and handoff status were both owner-scoped in S18/R3, and this one was missed.
- **Fix**: accept `ownerKey`, filter local files by session owner, and report the cloud count only to legacy/owner pairings (0 otherwise).
- **Regression?** No.

### L3 — `listFacts()` silently truncates at 500
- **Location**: `server/agent/durableMemory.ts:~600` (`factsRef(db, uid).limit(500).get()` in `listFacts`)
- **What breaks**: facts beyond the first 500 (unordered — no `orderBy`) never sync down, never appear in `getStatus` counts, and can be silently shadowed by `syncUp`'s by-id/by-text matching. No log or count signals the truncation.
- **Fix**: paginate the facts collection (or raise the limit with an `orderBy('updatedAtMs')`) and surface the total.
- **Regression?** No.

### L4 — Substring dedupe silently drops facts
- **Location**: `server/agent/memory.ts:~readUserMemory` (`base.includes(t)`) and `~appendUserMemory` (`current.includes(clean)`)
- **What breaks**: dedupe is a substring test, not an exact-line test — a new fact that happens to be a substring of existing memory text (or vice versa) is silently never recorded / never merged from the cloud.
- **Fix**: compare against the parsed exact fact lines (`parseMemoryFacts`-style set) instead of `String.includes`.
- **Regression?** No.

### L5 — `syncUp` uses whole-file mtime as every fact's `updatedAtMs`
- **Location**: `server/agent/durableMemory.ts:817–822` (`existing.updatedAtMs >= localFacts.mtimeMs` skip; `updatedAtMs: Math.max(localFacts.mtimeMs, …)`)
- **What breaks**: any rewrite of `memory.md` (e.g. the R4 byte-budget trim, or a manual edit) bumps the mtime, so every fact is re-upserted with a fresh `updatedAtMs` even when its text is unchanged — spurious cloud-newer churn that then propagates back through `syncDown`/app merge as if all facts changed.
- **Fix**: store per-fact timestamps, or only bump `updatedAtMs` for facts whose text actually changed vs the cloud copy.
- **Regression?** No.

### L6 — Two rolling summaries of the same chat can drift and duplicate context
- **Location**: `server/agent/historyWindow.ts` (`StoredChat.summary`, rolling summary of dropped turns) vs `server/agent/perChatMemory.ts` (`PerChatMemory.summary`, cheap-model rewrite on a 5-turn lag)
- **What breaks**: the same conversation is summarised twice by two independent mechanisms with different triggers, caps, and storage. If both blocks are fed to the model (prompt-injection wiring could not be verified — see below), the model gets duplicated, potentially contradictory context; if only one is fed, the other is dead weight that still costs a model call per refresh. No documented precedence between them.
- **Fix**: document which summary is prompt-visible and retire or merge the other; at minimum, make `refreshSummary` reuse `StoredChat.summary` when it already covers the same turns.
- **Regression?** No.

### L7 — `syncDown` writes cloud conversations to local files without claiming them; tie-breaks are inconsistent
- **Location**: `server/agent/durableMemory.ts:~780` (`writeLocalChat(chat)` in `syncDown`, no `claimSession`/owner check) and `server/agent/perChatMemory.ts:~loadPerChatMemory` (tie → cloud) vs `durableMemory.ts:mergeByUpdatedAtMs` (tie → local)
- **What breaks**: (a) an imported cloud conversation lands as a local file with no session-owner record, so it is legacy-owned by the stored-data rule — correct for the owner, but a cloud conversation id colliding with a second pairing's local session id would overwrite that pairing's chat. Random-UUID ids make this negligible, but the write path never checks. (b) The tie-break differs between the two LWW implementations; harmless today (ties are rare) but a latent inconsistency if either side is ever compared across modules.
- **Fix**: `claimSession(conv.id, ownerKey)` (or an owner check) before `writeLocalChat` in `syncDown`; pick one tie rule and document it in both modules.
- **Regression?** No.

## Could not verify (read-only constraint)
- **Recent merges `043f127`, `5061437`, `723aa3d`, `6d305fb`**: could not diff them — `git`/`exec` are forbidden inside this checkout by the task's security constraint. All findings above are judged on the current code state only; no finding is attributed to a specific merge.
- **Chat-pipeline wiring of per-chat recall**: whether `handleOrchestratedChat` (or the Gemini/OpenRouter loops) calls `loadPerChatMemory`/`recordChatTurn`, with what session id, and whether that call site is owner-checked, could not be verified — no search tool is available under this task's constraints and `server.ts` (4,498 lines) / `apiOrchestrator.ts` could not be fully read. The per-chat *routes* are verified gated (see "Verified sound"); the module functions themselves are owner-agnostic (Medium M2). A follow-up slice with search access should confirm the pipeline call sites.
- **Live callers of `syncDown`/`syncUp` besides `POST /api/memory/sync`**: could not enumerate without search. If any boot/job path calls them, H1's exposure is wider than the single owner-gated route.
- **Live callers passing `userFacts` to `writeIdentityDoc`**: could not enumerate; the 200-fact / 20-summary caps in that function may be dead code on the site side (persona's `savePersona` passes scalars only).
