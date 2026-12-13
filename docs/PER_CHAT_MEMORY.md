> **HISTORICAL branch/worktree header below — the work has since merged.** Read the design content, ignore branch/HOLD-PUSH lines.

# Per-chat memory — contract (site + app, verbatim)

User approved 2026-12-01 17:24 ("হ্যাঁ, বানাও"). His words for the design:
"প্রতিটা চ্যাট যেনো মনে রাখতে পারে সেই চ্যাটে কি কথা হয়েছে কি কাজ করানো
হয়েছে সেই অনুযায়ী সিদ্ধান্ত সিস্টেম" — each chat remembers what was said in
THAT chat and what work was done there, and decisions are made from it.

Branch: `feat/per-chat-memory`, base site main `0f7b33e` (key-pin merge).
Worktree: `~/workspace/wba-per-chat-memory/`. App mirror branch:
`feat/per-chat-memory` off Nexus-ai6 main `49b27be`, worktree
`~/workspace/nexus-ai6-per-chat-memory/`. This doc is the single contract —
the app leg mirrors it into `docs/PER_CHAT_MEMORY.md` in its own repo
without changing a word of the contract sections below.

## What this is — and what it is NOT

A SECOND memory layer. The shared memory layer (identity/facts/goals — one
pool across all chats, `nexus_users/{uid}/identity/shared`, P1 `IdentitySync`)
STAYS as-is. Nothing in this phase changes its shapes, its sync, or its
recall. Per-chat memory records, per conversation id, that chat's own
summary, decisions, work done and open items — and recall loads ONLY the
current chat's record.

## Storage — Firestore (single source, both sides read/write the same record)

- Path: `nexus_users/{uid}/conversations/{conversationId}/chatMemory/memory`
  — one document per conversation, doc id literally `"memory"`. The
  `nexus_users/{uid}` doc itself is NEVER written (same rule as P1).
- Shape, version 1 (verbatim — do not invent variants):

```ts
interface PerChatMemory {
  conversationId: string;
  summary: string; // rolling summary, rewritten by the cheap model
  decisions: Array<{ text: string; createdAtMs: number }>; // cap 50, newest first
  workDone: Array<{
    text: string;
    filesChanged?: string[];
    outcome?: string;
    createdAtMs: number;
  }>; // cap 50, newest first
  openItems: string[]; // cap 20
  summarizedUpToMs: number; // ms timestamp of the last message covered by summary
  summarizedTurnCount: number; // turns covered by the summary
  updatedAtMs: number;
  schemaVersion: 1;
}
```

- Merge rule: last-writer-wins by `updatedAtMs` per document (same
  discipline as `writeIdentityDoc`). A writer reads the current doc,
  appends, and writes with a strictly newer `updatedAtMs`. Never
  blind-overwrite from a stale read. All cloud functions are best-effort
  and NEVER throw when cloud is disabled or unreachable (mirror
  `durableMemory.ts`).
- The identity doc's `summaries` array (P1, cap newest 20) stays as-is and
  is NOT the per-chat record. The per-chat doc is authoritative for recall.
  Do not write both from the same turn.

## Local fallback (mirror `durableMemory.ts` discipline)

- Site: `data/chats/<safeSessionId>.memory.json`, using the same
  `safeSessionId` sanitiser as `durableMemory.ts`. Cloud disabled → the
  local file IS the record. When cloud is available, sync it on the same
  `updatedAtMs` rule (extend `syncDown`/`syncUp` or a dedicated sync —
  best-effort, never throws).
- App: Room entity `PerChatMemory` (`conversationId` primary key) +
  Firestore sync via the P1 `IdentitySync` pattern.

## Recall (read path)

- `loadPerChatMemory(conversationId): Promise<PerChatMemory | null>` —
  cloud first when enabled, else local. Never throws (null on failure).
- `buildPerChatMemoryBlock(memory: PerChatMemory | null): string` — context
  block; empty string when there is no memory. Format, verbatim:

```
In this chat so far:
Summary: <summary, or "Nothing recorded yet.">
Decisions: <one "• <text>" line each, or "None yet.">
Work done: <one "• <text>" line each, or "None yet.">
Open items: <one "• <text>" line each, or "None yet.">
```

- Injection points (site): the agent path in `apiOrchestrator.ts`
  (append after the persona base prompt at `systemOptions.personaPrompt`)
  and the casual path in `intentGate.ts` (append to the per-request prompt
  built from the snapshot — NOT the static `CASUAL_SYSTEM` const). The
  block is loaded ONLY for the conversation id of the current turn.
- App: the same block injected into the chat prompt in the app chat path
  alongside the shared identity block.

## Write-back (write path)

- `recordChatTurn(conversationId, turn)` where `turn = { userText,
  assistantText, toolsUsed: string[], filesChanged?: string[],
  decisions?: string[] }`. Appends `workDone` entries for completed tool
  actions (`toolsUsed` / `filesChanged`), appends caller-supplied
  decisions, updates `openItems` only when the caller supplies them.
  Never blocks the reply — fire-and-forget, best-effort, never throws.
- Summary refresh: when `summarizedTurnCount` lags the conversation turn
  count by >= 5 (or the summary is empty and the turn count is >= 2),
  rewrite `summary` with the cheapest model class (site: Flash-Lite via
  the existing `llmClient` / `geminiService`; app: the default cheap
  model) from the old summary + the new turns only — never re-read the
  full history. Async, best-effort, never blocks the reply. If the model
  call fails, keep the old summary.
- Write-back must NOT run on the casual fast path when no work was done
  (no tools, no decisions) — only the turn counter advances.

## Privacy boundary (hard rule, tested)

A chat's memory is visible ONLY inside that chat.
`loadPerChatMemory` takes an explicit conversation id; there is no
list-all or cross-chat read in the recall path. Tests MUST assert: two
chats with different content → recall for A contains none of B's text
(decisions, workDone, summary) and vice versa. Never include another
chat's memory in any prompt, log, or status response.

## Routes (site — auth-inherited like `memoryRoutes.ts`)

Each routes module exports `registerXRoutes(app: Express): void`. The
coordinator mounts them under the existing `/api` `requireServerAuth`
mount in `server.ts` at integration — workers do NOT touch `server.ts`.
New routes inherit server auth automatically.

- `GET /api/chat-memory/:conversationId` → `{ memory: PerChatMemory |
  null }`
- `POST /api/chat-memory/:conversationId/record` → body `{ turn }` →
  records a turn, returns `{ ok: true, updatedAtMs }`
- `GET /api/chat-memory/status` → `{ mode, configured, uidLinked,
  counts: { chatsWithMemory: number } }`

Every handler catches its own errors and answers 500 with a plain error
message (no secrets, no stack traces). Handlers never throw.

## Gates (all must pass before READY)

- Site: `npx tsc --noEmit` → 0 errors; `npm run build` clean; tests are
  plain `node:assert` + `npx tsx` scripts in
  `server/agent/__tests__/` (summary update, recall isolation between two
  chats, no cross-chat leak, local fallback with no env vars set);
  `<redacted>` grep over staged files → 0; free APIs only (Gemini +
  Groq + OpenRouter); no secrets in code/logs; never print token/key
  values; NO Sentinel permission system; NO "Muse-like" writing.
- App: harness `~/workspace/nexus-harness/harness.py` 8/8 (the 2 known
  pre-existing failures in `TestArtifactRegistry.kt` /
  `TestShopifyConnect.kt:239` are NOT yours — confirm they fail identically
  on pristine main if they appear); `<redacted>` grep → 0; `kotlinc`
  exit 0; JUnit for touched code, including a recall-isolation test.
- `/tmp` is a 512 MB tmpfs wiped on VM replacement — run installs under
  home; keep durable counts under `~/workspace/`. In a fresh/stale
  worktree run `npm install` FIRST before any `tsc` verification (stale
  `node_modules` fabricates tsc errors).

## What this phase does NOT do

- No change to shared memory shapes, the identity doc, or P1 sync.
- No always-on / push. No per-chat memory UI beyond what the chat path
  needs (a minimal status read is enough).
- No migration of `identity.summaries` into per-chat docs.

## Push / merge

- Push everything ready; do NOT watch CI green (user's 2026-12-01 14:59
  order: "পুস করো সব শুধু"). Push/merge proceeds on local verification.
- User approvals to quote verbatim if any check asks: "হ্যাঁ, বানাও"
  (2026-12-01 17:24, this work) + "সম্পুর্ন কাজ খুব তাড়াতাড়ি শেষ করো"
  (2026-12-01 17:08) + "পুস করো সব শুধু" (2026-12-01 14:59).
- If a runtime execution-risk check blocks a push/merge step, report its
  exact wording and STOP — do not bypass it.
- App push route: GitHub App installation token via the Railway worker
  `POST /api/github/installation-token`
  (`{"installationId":184892800}`, `x-api-key` = `BROWSER_WORKER_KEY`
  read at runtime from `~/workspace/nexus-browser-server-key.txt`, never
  printed); credential-helper push; restore remote to plain https; delete
  the temp token file.
