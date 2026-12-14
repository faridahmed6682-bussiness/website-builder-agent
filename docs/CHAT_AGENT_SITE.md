> **HISTORICAL branch/worktree header below — the work has since merged.** Read the design content, ignore branch/HOLD-PUSH lines.

# Chat agent — SITE phase: persona + durable memory + handoff

Branch: `feat/chat-agent-site`, base origin/main `2fe0aa8`.
Worktree: `~/workspace/wba-chat-agent-site/`. HOLD PUSH: local work only —
no push to remote, no merge to main, no CI — until the push-together signal.

## Goal

The site becomes the agent's second surface with the SAME identity and the
SAME memory as the app (Nexus-ai6). One assistant — same name, same warm /
measured / elegant Bengali voice, same facts — whether the user talks to the
app or to the site. A conversation started on the site continues in the app
and vice versa, via Firestore.

## Honest limits (do NOT claim otherwise)

- The site is NOT always-on: Render Free sleeps after 15 min idle; there is
  no keep-alive, no push sender, no WebSocket in this phase. "Always-on"
  presence stays the app's job (WorkManager + FCM). This phase makes the
  site's identity and memory durable and shared — not the site awake.
- Durable memory needs the user to set two env vars on Render (see below).
  Without them the site behaves exactly as today (local `data/memory.md`)
  and the status endpoint says so plainly.

## Shared contracts — VERBATIM, do not invent variants

### Identity line (from app P1 `AgentIdentity.buildIdentityLine`, verbatim)

- Name: trimmed to 30 chars, blank → `"Nexus"`.
- `warm` (default): `You are {name}, a warm, measured and helpful personal AI assistant — শুদ্ধ, মার্জিত, পরিমিত, শান্ত ও ইতিবাচক.`
- `playful`: `You are {name}, a playful, light and friendly personal AI assistant — a little humour is welcome, but stay helpful and honest.`
- `concise`: `You are {name}, a concise personal AI assistant — short answers, no extra words, straight to the point.`

### MemoryFiles context block (from app `MemoryFilesStore.buildContextBlock`)

Non-blank entries only, joined with blank lines, in this order:
`About the user:\n{memory}` / `Character:\n{character}` / `Identity:\n{identity}`.
All three blank → `""`.

### Firestore identity mirror doc — `nexus_users/{uid}/identity/shared`

Doc id literally `"shared"`, merge-write. Fields (defined by app P1 plan;
P1's `IdentitySync` writes this from the app side — the site reads it and
may merge-write the same shape, last-writer-wins per field group by
`updatedAtMs`):
`assistantName`, `personality`, `identityText`, `characterText`,
`memoryText`, `userFacts` (array of `{id, text, createdAtMs, updatedAtMs}`,
cap newest 200 by `updatedAtMs`), `summaries` (array of `{conversationId,
summary, summarizedUpToMs, summarizedTurnCount, updatedAtMs}`, cap newest
20), `updatedAtMs`, `schemaVersion = 1`, `ownerUid`.

### Firestore collections (exact app shapes — `FirebaseManager`/`FirebaseSync`)

- `nexus_users/{uid}/conversations/{id}`: `{title, createdAtMs, updatedAtMs, isScheduled}`
- `nexus_users/{uid}/conversations/{id}/messages/{id}`: `{text, role, toolLabel?, createdAtMs}` where role is `USER | ASSISTANT | TOOL`
- `nexus_users/{uid}/facts/{id}`: `{text, createdAtMs, updatedAtMs}`
- `nexus_users/{uid}/goals/{id}`: `{title, target, progressPercent, createdAtMs, updatedAtMs}`
- Merge rules: upsert by document id; conversations/facts/goals carry
  `updatedAtMs` — a cloud row is skipped when the local row is newer or
  equal; messages are immutable, upserted by id unconditionally.
- The `nexus_users/{uid}` doc itself is never written by the app; the site
  must not write it either (only the `identity/shared` doc and the
  subcollections above).

## Env vars (all optional; set by the USER in the Render dashboard, never in chat, never in code)

- `FIREBASE_SERVICE_ACCOUNT_JSON` — full service-account JSON for project
  `nexus-ai-9df20`, enables the Admin SDK. Absent → local-only mode.
- `AGENT_FIRESTORE_UID` — the user's Firebase uid (copied once from the app).
  Absent → local-only mode (no cloud reads/writes).
- Local mirror is always kept: `data/memory.md` and `data/chats/*.json`
  remain the fallback and the local source of truth when cloud is absent.

## Module map (disjoint ownership — do not touch another worker's files)

- W1 persona: NEW `server/agent/persona.ts` (Snapshot type, `cleanName`,
  `buildIdentityLine`, `buildFactsBlock`, `buildBasePrompt`, load/save of
  persona from `data/persona.json` + Firestore identity doc via W2's
  reader); edits to `server/agent/intentGate.ts` (CASUAL_SYSTEM),
  `server/agent/websiteDeployer.ts` (conversational fast-path + General
  Assistant section + `getNexusSystemInstruction`), `server/agent/apiOrchestrator.ts`
  (casual path: replace the first-1500-chars-of-memory.md injection with the
  persona base prompt); NEW `server/agent/personaRoutes.ts`
  (`GET /api/persona`, `POST /api/persona`, auth-gated by the existing
  `/api` mount). Must NOT touch `server.ts`, `server/agent/memory.ts`,
  `server/agent/durableMemory.ts`, `server/agent/handoff*.ts`, `src/`.
- W2 durable memory: NEW `server/agent/durableMemory.ts` — Admin SDK init
  (env-gated, never throws when unconfigured; `isCloudEnabled()`,
  `getStatus()`), Firestore CRUD for `identity/shared`, facts,
  conversations, messages, goals with the merge rules above, plus a local
  mirror; minimal additive hooks in `server/agent/memory.ts`
  (read-through/write-through — keep every existing export working);
  NEW `server/agent/memoryRoutes.ts` (`GET /api/memory/status`,
  `POST /api/memory/sync` — manual sync-down/up, best-effort, never
  throws); add `firebase-admin` to `package.json` + `package-lock.json`
  (`npm install` in the worktree; `/tmp` is a 512 MB tmpfs — install under
  home). Must NOT touch `server.ts`, `persona*.ts`, `handoff*.ts`, `src/`.
- W3 handoff: NEW `server/agent/handoff.ts` — `listCloudConversations()`,
  `continueInSite(cloudId)` (load a cloud conversation into a local site
  session `data/chats/<session>.json` in the site's existing shape, return
  the session id), `syncSiteTurnToCloud(sessionId)` (write conversation +
  new messages in the app's exact shapes); NEW
  `server/agent/handoffRoutes.ts` (`GET /api/handoff/conversations`,
  `POST /api/handoff/:id/continue`, `GET /api/handoff/status`). Codes
  against W2's API contract below — W2 implements it, W3 consumes it; if a
  function is missing when W3 runs, W3 implements a local fallback behind
  the same signature and flags it in its report. Must NOT touch
  `server.ts`, `memory.ts`, `persona*.ts`, `src/`.
- W4 client UI: NEW `src/components/AgentPanel.tsx` (persona name +
  personality + Memory/Character/Identity editing via `/api/persona`,
  memory status via `/api/memory/status` — local/cloud, counts, linked or
  not); edits to `src/components/SidebarDrawer.tsx` (merge the server
  conversation list from `/api/handoff/conversations` with the IndexedDB
  list; a cloud conversation shows a Continue button that calls
  `POST /api/handoff/:id/continue` and opens the returned session) and
  `src/App.tsx` (mount the panel — minimal wiring only). Must NOT touch
  `server/`.
- W5 tests + verification: NEW `server/agent/__tests__/` — plain
  `node:assert` + `npx tsx` scripts (this repo has NO test runner; do not
  add a framework): persona golden tests (identity line strings verbatim,
  MemoryFiles block, base-prompt composition), durable-memory fallback
  tests (no env vars → local-only, no throw; merge-rule unit tests),
  handoff mapping tests (site chat JSON ↔ Firestore docs, round-trip);
  fills in this design doc as-built; runs the gates at the end. Must NOT
  edit implementation files (only tests + this doc).

## W2 API contract (W3 codes against these exact signatures)

```ts
// server/agent/durableMemory.ts
export function isCloudEnabled(): boolean;
export function getStatus(): Promise<{ mode: 'local' | 'cloud'; configured: boolean; uidLinked: boolean; uid: string | null; counts: { facts: number; conversations: number }; lastSyncAtMs: number | null }>;
export function readIdentityDoc(): Promise<IdentityDoc | null>; // IdentityDoc = { assistantName, personality, identityText, characterText, memoryText, userFacts, summaries, updatedAtMs, schemaVersion, ownerUid }
export function writeIdentityDoc(patch: Partial<IdentityDoc> & { updatedAtMs: number }): Promise<void>; // merge-write, only when patch.updatedAtMs > cloud updatedAtMs
export function listFacts(): Promise<Array<{ id: string; text: string; createdAtMs: number; updatedAtMs: number }>>;
export function upsertFact(fact: { id: string; text: string; createdAtMs: number; updatedAtMs: number }): Promise<void>;
export function listCloudConversations(): Promise<Array<{ id: string; title: string; createdAtMs: number; updatedAtMs: number; isScheduled: boolean }>>;
export function getCloudMessages(conversationId: string): Promise<Array<{ id: string; text: string; role: string; toolLabel?: string; createdAtMs: number }>>;
export function upsertCloudConversation(conv: { id: string; title: string; createdAtMs: number; updatedAtMs: number; isScheduled: boolean }): Promise<void>;
export function upsertCloudMessage(conversationId: string, msg: { id: string; text: string; role: string; toolLabel?: string; createdAtMs: number }): Promise<void>;
export function syncDown(): Promise<{ conversations: number; messages: number; facts: number; skipped: number }>;
export function syncUp(): Promise<{ conversations: number; messages: number; facts: number }>;
```

All cloud functions must no-op (resolve, never throw) when cloud is not
enabled. Never log key/token values; never log the service-account JSON.

## Server mounting (coordinator does this at integration — workers do NOT touch `server.ts`)

Each routes module exports `registerXRoutes(app: Express): void`. The
coordinator adds the three mount calls under the existing `/api`
`requireServerAuth` mount. New routes inherit server auth automatically.

## Gates (all must pass before READY)

- `npx tsc --noEmit` → 0 errors (`npm run lint`).
- `npm run build` clean (`tsc` + `vite build`).
- Local server boots (`npx tsx server.ts`) and `GET /api/health` → 200.
- Search all touched files for the literal redaction-placeholder string
  (the word redacted inside angle brackets) → 0 hits in staged code
  (that placeholder is a redaction artifact, never valid code).
- Free APIs only (Gemini + Groq + OpenRouter). No paid API, no card.
- No secrets in code/logs; never print token/key values.
- NO Sentinel permission system. NO "Muse-like" writing anywhere.

## As-built notes (W5 verification, 2026-12-01)

- **W1 `persona.ts` (landed).** Real exports differ from the signatures
  sketched in the attempt-1 tests; the tests were adapted and the verbatim
  strings are untouched. `buildMemoryFilesBlock(snapshot)` and
  `buildFactsBlock(snapshot)` take the whole `Snapshot`
  (`{ assistantName, personality, memoryText, characterText, identityText,
  updatedAtMs, facts?: string[] }`) — facts are plain strings, not
  `userFacts` objects. Facts-block format as built (fixed 2026-12-01 by the
  coordinator after W5 flagged the drift): app P1 verbatim — `Saved facts
  about the user:` followed by one `• <fact>` line each; blanks dropped,
  uncapped; empty → `No saved facts about the user yet.` (always included
  in the base prompt, as in the app).
  `buildMemoryFilesBlock` trims each entry. Base-prompt composition as
  built: identity line + language rule + concise/honest rule + never-invent
  rule + browser/tools instruction + clean-Bengali rule + `Today is …
  (Asia/Dhaka).` + facts block + MemoryFiles block.
  W5: `test-persona.ts` **31/31 checks pass**.
- **W2 `durableMemory.ts` (landed).** All 12 contract functions present,
  plus the pure merge helpers `mergeByUpdatedAtMs` /
  `upsertMessagesById`. W5: `test-durable-memory.ts` **20/20 checks pass**
  with no Firebase env vars set (local-only fallback + merge rules).
- **W3 `handoff.ts` (landed, with deviations).**
  - `continueInSite()` **throws** `HandoffError` (status 503, `Cloud memory
    is not configured.`) when cloud is not configured — it does not resolve
    null. The routes layer maps it to HTTP 503. The W5 test pins this.
  - `listCloudConversations()` returns the **merged** cloud + local list
    (`MergedConversation` adds `source` / `messageCount`), not the
    cloud-only list that W2's same-named function returns.
  - TOOL → `model` with a `[toolLabel] ` text prefix — the label is
    preserved in the text, not dropped.
  - The pure mappers `siteChatToCloudConversation` /
    `siteMessageToCloudMessage` / `cloudConversationToSiteChat` are exported
    (added 2026-12-01 by the coordinator after W5 flagged them missing);
    `test-handoff.ts` **9/9 checks pass**.
- **Test runner.** Tests are plain `node:assert` scripts run with
  `npx tsx server/agent/__tests__/test-<name>.ts` (`tsx` is a
  devDependency). While W2's `npm install firebase-admin` was running,
  `node_modules/.bin` was briefly absent and `npx tsx` reported
  `tsx: not found` — the fallback is
  `node node_modules/tsx/dist/cli.mjs <test file>`. Once the install
  finished, `npx tsx` works again.
- **Integration fixes (coordinator, 2026-12-01).** (1) Facts were truncated
  to 300 chars each in `readLocalFacts`/`extractCloudFacts`, cutting the
  ~820-char BACKEND/EXPRESS rule mid-sentence — truncation removed
  (20-fact cap bounds the total). (2) Facts were read from memory.md only
  when `persona.json` had none, so a saved file cached stale facts forever
  — facts are now re-read fresh from memory.md on every load. Live-verified:
  `GET /api/persona` returns the whole BACKEND RULE fact (817 chars,
  contains EXPRESS RULE). (3) Routes mounted in `server.ts` by the
  coordinator (`registerPersonaRoutes` / `registerMemoryRoutes` /
  `registerHandoffRoutes`); live smoke test on port 3101: health 200,
  persona/memory-status/handoff-status/conversations/sync all 200 in local
  mode, continue-without-cloud 503, POST persona saves.

## Google sign-in + per-login key pools (2026-12-06)

User order: "রেন্ডার থেকে কি সরাও আর গুগল সাইন ইন সিস্টেম করো" — build +
prove sign-in FIRST, remove the Render env keys only after it is live.
Safe order stands; env keys stay functional until the proof gate passes.

- **Flow:** Firebase Authentication (Google provider) — NOT Google
  Identity Services (GIS was built as aab54e2, then dropped 2026-12-06
  ~00:44 in favour of Firebase Auth). The browser signs in with
  Firebase Auth and POSTs the Firebase ID token to
  `POST /api/google/signin`. The server verifies it with the Admin SDK
  (`admin.auth().verifyIdToken()` — signature, issuer, audience, expiry;
  the SDK is initialised once by `durableMemory.ts`, never a second app)
  and stores only the verified profile — no token, no encryption needed.
  There is no nonce (the Firebase flow has none) and no
  `GOOGLE_SIGNIN_CLIENT_ID` (no Cloud OAuth client is created). Routes:
  `GET /api/google/config` (server-side readiness — Admin SDK
  available; `clientId` is always null), `POST /api/google/signin`,
  `GET /api/google/connection`, `POST /api/google/disconnect`. No
  callback route. Firebase web config reaches the client via the
  `VITE_FIREBASE_*` Render env vars (set in the dashboard, never in
  code); the Google provider + authorized domain are enabled in the
  Firebase console for project nexus-ai-9df20.
- **Identity:** the Firebase Auth `uid` is the per-account key (never
  the email, never the Google `sub` — the uid is a different value for
  the same person). `server/agent/googleSignIn.ts` exports
  `verifyFirebaseIdToken(idToken)` / `getGoogleIdentity(pairingId)` /
  `googleUidForPairing(pairingId)` — the boundary the pool code calls;
  the uid never comes from the client.
- **Admins:** faridahmed6682@gmail.com and foridahmed6682@gmail.com are
  the two main admins. The list lives in ONE place —
  `ADMIN_EMAILS` + `isAdmin(email)` in `server/agent/googleSignIn.ts`
  (case-insensitive) — and every admin decision calls it; the identity
  record and `GET /api/google/connection` carry
  `role: 'admin' | 'user'`. This mirrors the Firestore rules, where the
  same two emails are already the admins (email-based, equal power).
  No admin panel is built yet — the future panel can reuse the existing
  `nexus_roles` role system (USER / MODERATOR / ADMIN). No rules change
  was needed for admin.
- **Pools:** `server/agent/userKeyPools.ts`. One pool per Firebase
  account: `nexus_users/{uid}/keyPools/{provider}` (one doc per
  provider: gemini/groq/openrouter) +
  `nexus_users/{uid}/settings/preferences`. `{uid}` is the acting user's
  Firebase Auth uid from the verified ID token — it is BOTH the
  Firestore root and the per-account key; there is no separate shared
  root and no intermediate per-account doc. The `ownerUid` field is
  checked on every read/write and must equal the parent id AND the token
  uid; a mismatch reads as not-found. The `nexus_users/{uid}` doc itself
  is never written. Keys are AES-256-GCM encrypted at rest
  (`KEY_POOL_ENCRYPTION_KEY` env, else a SERVER_AUTH_TOKEN-derived key,
  else a machine-local file key); decryption happens only inside the LLM
  call path; the Keys tab sees masked rows only. Fail closed: no
  Firestore → no keys, never another user's pool. The server uses the
  Admin SDK (rules bypassed); the live rules are defence-in-depth only
  — the parent must confirm the `nexus_users/{uid}` wildcard in the
  console covers the new `keyPools` subcollection name, and if the live
  rules enumerate subcollection names instead, publish this block
  (console flow only, never a rules file in the repo):
  ```
  match /nexus_users/{uid}/keyPools/{provider} {
    allow read, write: if request.auth != null && request.auth.uid == uid;
  }
  ```
  (merged with the live rules; keep the existing admin/roles lines and
  the deny-all default — read the current rules first, never overwrite
  blindly.) GIS-era pool docs
  (`nexus_users/{uid}/keyPools/{googleSub}/providers/{provider}`) are
  orphaned, not migrated — the user re-adds his keys via the Keys page.
- **Resolution:** `server/router/keys.ts`, `modelChain.ts`,
  `apiOrchestrator.ts` resolve keys per acting user (verified Firebase
  uid, threaded from the stored identity — never from body/query/path);
  `keyState.ts` health state is namespaced by owner uid (same value held
  by two accounts = two entries — separate cooldowns/budgets/401-disable).
  Env keys stay shared (namespace ''). Signed-in Keys-tab adds go to the
  caller's Firestore pool (`pool-<provider>-<keyId>` ids); signed-out
  adds keep the old JSON path.
- **Restore gating:** `restoreServerKeysFromLocal` must never run
  signed-out and never seed one user's keys into another user's pool
  (`canRestoreServerKeys(uid)`; server rejects restore-flagged
  `POST /api/secrets` without an identity with 401).
- **Migration:** NO server-side env→Firestore migration — the user adds
  his keys via the Keys page UI himself (bulk upload). No key value is
  ever printed, logged, or stored outside Firestore.

## What waits on P1/P6 (app side, in progress — track, do not duplicate)

- P1 `IdentitySync` (I4, not yet written): writes `identity/shared` from
  the app. Until it lands, the site is the only writer of that doc — the
  shape above is fixed, so no rework is needed when P1 lands. If P1's
  coordinator changes the shape, the site follows P1 (the app is the home).
- P6 handoff hardening (message queue, route guardrails, tool-loop policy):
  app-side delivery guarantees. The site's handoff here is the Firestore
  contract only — it does not depend on P6's internals, only on the
  conversation/message shapes above, which P6 does not change.
- Open decision for the user (not this phase): how the site learns the uid
  without an env var (app-posted link flow). Env var is the phase-1 bridge.
