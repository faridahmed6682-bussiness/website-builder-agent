# Website Builder Agent — Nexus AI Studio (BN + EN)

**একটি সার্ভিস, একটি লিংক, একটি কমান্ড।** An AI website-builder agent: type a request
("make me a shop website") and get a built website with live preview + download +
one-click deploy. Free-only — Gemini / Groq / OpenRouter free tiers, $0, no card.

> **সৎ দাবি (honest claim):** this system is stronger than a single Pro plan **at building
> work** — many providers, many good models, quotas that stack, plus 120 tools, 674 skills,> plan-first, verify-then-fix loops, memory and a multi-agent team. Raw single-model
> frontier capability (paid Gemini Pro / Argon) is still above any single free model —
> the win is at **system level**, not raw model level. See "Why it beats Pro" below.

---

## 1. Quick start — one service by default, one command

```bash
npm install
npm run dev        # or: npx tsx server.ts   (PORT env, default 3000)
```

Open `http://localhost:3000`. That is the whole service: the agent UI (PWA) **and**
the embedded LLM router on the same port (`/v1/*`). No second service to
deploy in the default single-process setup (see §18 for the optional
two-service Render split).

### Termux (phone)

```bash
# F-Droid Termux (the Play Store build is outdated)
pkg install nodejs-lts git
git clone <this-repo> website-builder-agent
cd website-builder-agent
npm install
npm run dev
termux-wake-lock   # keep it awake in a second session
```

Open `http://localhost:3000` in the phone browser. Ports are env-configurable
(`PORT`). Memory/projects live on the phone only here — see "Memory".

### Render (24/7, free)

1. Create the repo (see "Deploy from the parent" in the handover — the repo is
   created by the operator, not by this agent) and push this code.
2. Render dashboard → **New → Web Service → from the repo** (or Blueprint with
   `render.yaml` — API service `website-builder-agent`, free plan; the
   optional worker service is §18).
   - Build: `npm ci --include=dev && npm run build:api` (worker: `npm ci --include=dev && npm run build:worker`)
   - Start: `node --max-old-space-size=256 --max-semi-space-size=8 dist-server/server.js` (heap cap on the start command, not `NODE_OPTIONS`, so builds are not capped)
   - Health check: `/api/health`
3. Set the env vars below in the Render dashboard (never in code).
4. Open the service URL. Done — one link for users (the optional §18
   worker is internal-only and serves no UI).

> The start command MUST match `render.yaml` — the Blueprint is the source of truth for the deploy (the dashboard value wins on a Blueprint-detached service, so if the service was ever set up by hand, update the dashboard to match `render.yaml`). The pre-R3 `npx tsx server.ts` start is retired: under tsx the server boots at ~338 MB RSS vs ~162 MB on plain Node, back into the failure mode R2 fixed.

**Render free limits (honest):** 750 instance-hours/month per workspace,
**shared** across every free service in it (with the §18 split, API + worker
draw from the same 750 — not 750 each); sleeps after 15 min idle (~1 min
wake); no persistent disk on free — `data/` (memory, chats, projects, stored
keys) is wiped on redeploy, so re-add keys after each deploy and use
**GET /api/backup** to export memory + projects + chats first. Do **not** add
keep-alive pingers to either service — always-awake services exhaust the
shared hours and Render suspends free services until the next month (§18).
Long background jobs belong on Termux, or accept the sleep/wake cycle.

---

## 2. Environment variables

Keys are **env-only or dashboard-entered, never in code/logs/chat**. The user
enters key values himself (dashboard Keys tab or env vars at deploy time) —
never ask for them in chat.

| Variable | Required | What it is |
|---|---|---|
| `GEMINI_API_KEYS` | main (or dashboard pool / keyless tier) | Comma-separated Gemini keys — **one key per Google Cloud project** (the user has 10, each from its own account; counts as of 2026-12-14). Quotas are PER PROJECT, not per key: keys from different projects each carry their own Hydrogen quota. Rotation is round-robin with per-key cooldown on 429. |
| `GROQ_API_KEYS` | recommended | Groq keys, comma-separated (user has 11, as of 2026-12-14). Groq free caps are **per organization** (30 RPM / 1,000 RPD per chat model) — rotation adds availability, not multiplied quota. |
| `OPENROUTER_API_KEYS` | recommended | OpenRouter keys, comma-separated (user has 8, as of 2026-12-14). OpenRouter free is **50 requests/day TOTAL** across free models (20 RPM, shared pool) — extra keys add availability, not quota. |
| `GEMINI_API_KEY` / `GROQ_API_KEY` / `OPENROUTER_API_KEY` | no | Legacy single-key forms, merged into the lists if not already listed. |
| `ROUTER_API_KEY` | no | Protects the embedded router's `/v1` endpoint for outside callers. When unset, a random key is generated at boot (in memory only); the agent uses it internally. |
| `FREE_LLM_API_URL` / `FREE_LLM_API_KEY` | no | **Optional override** for an external FreeLLMAPI. Leave unset to use the embedded router. |
| `FREE_LLM_API_MODEL` | no | Router model, default `auto:balanced`. Also `auto:fast/smart/reliable/cheap`, `auto:<profile>`, or an explicit id. |
| `FREE_LLM_API_MODEL_CODING` / `_PLANNING` / `_CHAT` / `_CHEAP` | no | Per-task chain overrides (comma-separated; IDs verified live, unknown IDs dropped). |
| `FREE_LLM_API_ROUTING` | no | `off` disables per-task routing. |
| `GITHUB_TOKEN` | no | PAT (repo scope) fallback for pushes. Prefer the Connect GitHub button (OAuth or PAT, encrypted server-side). |
| `GITHUB_OAUTH_CLIENT_ID` / `GITHUB_OAUTH_CLIENT_SECRET` | no | GitHub OAuth App for the one-click authorize flow (see §9). |
| `GITHUB_TOKEN_ENCRYPTION_KEY` | no | 64 hex chars (or base64 32 bytes) for the encrypted GitHub token store. When unset, a machine-local key is generated once in `data/` (0600). |
| `RENDER_DEPLOY_HOOK_URL` | no | Render Deploy Hook URL for the one-click Deploy button (paste after creating the static site from the repo once). |
| `RENDER_API_KEY` / `RENDER_SERVICE_ID` / `RENDER_SERVICE_URL` | no | Optional — live deploy status + live URL in the Deploy button. |
| `BROWSER_WORKER_URL` / `BROWSER_WORKER_KEY` / `BROWSER_WORKER_URL2` | no | The user's existing browser worker (Nexus) for `browse_task` / `browse_job` / `browse_vision` / `build_site`. |
| `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` / `GOOGLE_OAUTH_REFRESH_TOKEN` | no | Google APIs (Gmail/Calendar/Drive/Docs tools). |
| `FIREBASE_CONFIG_ENCRYPTION_KEY` | no | 64 hex chars (or base64 32 bytes) for the encrypted Firebase config store. When unset, a machine-local key is generated once in `data/` (0600). |
| `FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS` | no | **rotation-only**: when rotating `FIREBASE_CONFIG_ENCRYPTION_KEY`, set this to the old value (same 64-hex/base64 format) so a config encrypted under it stays readable; it is re-encrypted under the new key on first read, after which this can be removed. |
| `FIREBASE_TOKEN` | no | One-time `npx firebase-tools login:ci` output; only for Deploy to Firebase Hosting. |
| `APP_URL` | no | Public service URL (used for the GitHub OAuth callback URL). |
| `SERVER_AUTH_TOKEN` | **yes (durability)** | Durable pairing/auth token. Without it the token regenerates on redeploy (browsers must re-pair) and the GitHub-token / key-pool encryption keys derived from it change, orphaning stored data. Set once in Render env vars; do not rotate casually. |
| `KEY_POOL_ENCRYPTION_KEY` | **yes (durability)** | 64 hex chars (or base64 32 bytes) encrypting per-user key pools. Fallback chain: derived from `SERVER_AUTH_TOKEN`, then a machine-local file key (lost on redeploy, orphaning stored pool keys). |
| `VITE_FIREBASE_API_KEY` / `VITE_FIREBASE_AUTH_DOMAIN` / `VITE_FIREBASE_PROJECT_ID` / `VITE_FIREBASE_APP_ID` | yes for Google sign-in | Firebase web config read by `src/lib/firebaseClient.ts`. **Build-time** vars — Vite inlines them during `npm run build`, so they must be set before the build, not just at runtime. Without all four, Google sign-in reports "not configured". |
| `PORT` | no | Default 3000. |
| `SERVICE_ROLE` | no | Two-service split only (§18): `api` on the main service, `worker` on the worker service. Unset = `all` (single process, the default). |
| `WORKER_URL` | no | Two-service split only (§18): worker service base URL, API service only. Already set in the dashboard (2026-12-13); on a fresh setup set it **last**, after the worker is healthy. Unset = verify/MCP run locally (also the rollback). |
| `WORKER_SHARED_SECRET` | split only | Two-service split only (§18): shared API↔worker secret, identical value on both services, dashboard-entered, never in code/logs/chat. |
| `WORKER_TRUST_PROXY` | split only | Two-service split only (§18): worker service only, value `render` (declared in `render.yaml`). Lets the worker's rate brake key on the proxy-appended last `X-Forwarded-For` entry; unset = socket-address bucket (fail-safe). Never set on the API service. |
| `FREEAI_API_TOKEN` / `FREE_TIER_IDENTITY_SALT` | keyless tier | Server-held FreeAI token + cap-identity salt for keyless visitors. **API service only — never on the worker** (generated code executes there). Unset token = FreeAI lane off; other free lanes still run. |
| `FREE_TIER_ENABLED` | no | Kill switch: `off`/`0`/`false`/`no` parks the whole keyless free tier instantly. Declared `sync: false` in `render.yaml`. |
| `FREE_PROVIDER_<ID>_ENABLED` | no | Per-lane kill switch (`false` parks one free-provider lane). One var per lane id, all declared in `render.yaml`. |
| Free-lane keys (`ZAI_API_KEY`, `AGNES_API_KEY`, `REQUESTY_API_KEY`, `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_WORKERS_AI_TOKEN`, `XKIRO_API_KEY`, `SAMBANOVA_API_KEY`, `ROUTEWAY_API_KEY`, `BAZAARLINK_API_KEY`, `NARA_API_KEY`, `TOKENHARBOR_API_KEY`, `NSCALE_API_KEY`, `NOVITA_API_KEY`, `SEALION_API_KEY`, `BYTEZ_API_KEY`, `MORPH_API_KEY`, `SENSENOVA_API_KEY`, `PUBLICAI_API_KEY`, `INFERENCE_NET_API_KEY`, `LONGCAT_API_KEY`) | no | Server-held free-provider lane keys; each lane is off until its key is set. **API service only — never on the worker, never in the GEMINI/GROQ/OPENROUTER lists.** Keyless lanes (Kilo/Pollinations/AI Horde/UncloseAI) need no env. |
| `FIREBASE_SERVICE_ACCOUNT_JSON` / `AGENT_FIRESTORE_UID` | no | Durable Firestore memory; unset = silently local-only memory. |
| MCP credential vars (`SUPABASE_ACCESS_TOKEN`/`SUPABASE_PROJECT_REF`, `STRIPE_SECRET_KEY`, `SENTRY_AUTH_TOKEN`/`SENTRY_HOST`, `RAILWAY_API_TOKEN`, `GSC_CLIENT_ID`/`GSC_CLIENT_SECRET`/`GSC_REFRESH_TOKEN`/`GSC_SITE_URL(S)`, `MCP_<SERVER>_ENABLED`, `*_MCP_ALLOW_WRITES`) | no | Server-env fallback credentials/switches for the MCP servers (per-user dashboard config is preferred). See `docs/MCP.md`. |
| Tuning/optional (`PARALLEL_CODERS_MAX`, `HISTORY_WINDOW_TURNS`, `AGENT_LOOP_MAX_OUTPUT_TOKENS`, `TOOL_RESULT_MAX_CHARS`, `GEMINI_DAILY_BUDGET`, `GEMINI_DECISION_ENABLED`, `DISABLE_TURN_TIMEOUT`/`ENABLE_TURN_TIMEOUT`, `SEARXNG_URL`, `PUBLIC_URL`/`SITE_URL`, `FREE_LLM_API_IMAGE_MODEL`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_MCP_ALLOWED_REPOS`, `ALLOW_GITHUB_SYNC`, `DESH_API_BASE_URL`, `RENDER_OWNER_ID`, `NEXUS_RESUME_STALENESS_MS`, `NEXUS_TURN_CHECKPOINTS_DIR`, `FREE_TIER_USAGE_FILE`, `FREEAI_API_BASE_URL`) | no | All declared `sync: false` in `render.yaml` and listed empty in `.env.example` — that pair is the complete env census for shipped code (dev-only PWA_DEV/VITE_HOST are in .env.example only, never on Render); this table is the summary. |


**Keyless visitors:** with no keys of their own, visitors run on the
free lanes above (no turn limit; concurrency 1 + owner priority +
kill switches). Signed-in users run on their own pools. Live call is
own-key only. Full lane/model routing: `server/agent/freeProviders.ts`.

**TypeScript alias note (A25-13):** `typescript` in `package.json`
is `npm:@typescript/typescript6` and `@typescript/native` is
`npm:typescript@^7` — two majors side by side under swapped names,
deliberately (build is version-sensitive; see `render.yaml`).

### Key entry — two ways (same result)

1. **Dashboard Keys tab** (in the app: header → Dashboard → Keys): pick a provider,
   paste a key, Add. Per-key live/limited status is shown; values are never shown.
   Signed-in users' dashboard keys live in per-login Firestore key
   pools (`nexus_users/{uid}/keyPools`, encrypted with
   `KEY_POOL_ENCRYPTION_KEY`); signed-out/browser-paired keys stay in
   that browser's pairing pool. Env keys below are the server-wide
   fallback lists.
2. **Env vars** at deploy time: `GEMINI_API_KEYS`, `GROQ_API_KEYS`,
   `OPENROUTER_API_KEYS` (comma-separated). Env keys are read-only in the
   dashboard — unset the env var to remove one.

---

## 3. Merge — FreeLLMAPI + agent in ONE place

The agent's server embeds a FreeLLMAPI-compatible router in the same Node
process (same port). `FREE_LLM_API_URL` is internal now; by default one
Render service (optional two-service split: §18), one Termux command
(`npm run dev`), one link.

Folder layout:

```
server.ts                  # composition entry (Express app, all /api/* routes)
server/agent/              # the agent: orchestrator, tools, skills, chain, memory…
server/agent/nexusData/    # bundled offline catalogs (APIs, free tiers, Desh, RAG stopwords)
server/router/             # the embedded router (from-scratch, Gemini/Groq/OpenRouter only)
  keys.ts  providers.ts  index.ts   # + NOTICE.md (credits FreeLLMAPI, MIT, as inspiration)
src/components/           # UI: chat, DeployButton, GitHubConnectButton,
                           # FirebaseConnectButton, Dashboard, VoiceInput, TeamStatus…
```

The embedded router is an **original from-scratch implementation** of the
OpenAI-compatible `/v1/chat/completions` interface for Gemini/Groq/OpenRouter
only — it is NOT a copy of FreeLLMAPI's code. FreeLLMAPI (MIT) remains an
optional external override (`FREE_LLM_API_URL` + `FREE_LLM_API_KEY`).
**Honest note:** upstream FreeLLMAPI updates now need manual merging.

---

## 4. What the agent has — tools & skills (verified live)

- **674 skills** (649 after the Nexus-hi registry, the 5 new skills
  (`code-review`, `testing`, `security-audit`, `accessibility`,
  `performance-optimization`) and the three skill-import batches, then
  + 12 Pocock (`pocock-*`) + 6 Addy Osmani + `ponytail` + `nonhuman`
  + `shadcn-admin-dashboard` + 4 official Gemini skills
  (`gemini-api-dev`, `gemini-live-api-dev`, `gemini-api-cli`,
  `gemini-omni-flash-api` — google-gemini/gemini-skills, Apache-2.0,
  vendored verbatim under `server/agent/skills/gemini/`) = 674 — most entries
  are short stubs whose full text lives in their `SKILL.md` where one
  exists, inlined server-side by `read_skill` (41 registry entries have
  no `SKILL.md` and carry only their inline registry text). The registry loads at runtime; `read_skill`
  fetches any skill by name (its description list is generated from the
  registry, never a hardcoded copy that drifts);
  the agent loop auto-triggers skills from the `triggers` field (top 3
  matches pre-loaded with full instruction text intact).
- **120 tools** registered in the agent loop, **102 in the model-facing
  allow-list** (the rest are legacy aliases, setup helpers or coordination
  protocols the model does not call — e.g. `fileRead`/`fileWrite` are aliases
  of `view_file`/`write_to_file`; `bash` is an alias of `run_command`).
  (The live counts are `CODING_SKILLS_REGISTRY.length` (674) and  `CORE_TOOL_NAMES.size` (102), pinned by
  `server/agent/__tests__/test-readme-counts.ts`, which fails
  when this README's numbers drift. The per-family breakdown that used
  to sit here was deleted — it was from the original 98-tool layout
  and no longer summed to the live 120.)
- New GitHub tools: `github_pull_request` (create/list PRs — review instead of
  direct push), `github_issues` (create/list/comment — bug tracking),
  `github_actions` (trigger + check CI runs), `github_release` (publish a
  release with a ZIP/asset), `github_code_search` (search code for examples).

Every registered tool has a working implementation or a clean not-configured
error. (Honest exceptions: `figma_import` returns "not implemented" and `focus_mode` sets no state — both fail honestly via the text-JSON fallback path; deleting or implementing them is deferred to 2027-01-14, C30-L4 — they stay outside the 102 model-facing allow-list meanwhile.)

---

## 5. Quality loops — why it beats many paid models (at building work)

1. **Plan-first:** the planning-mode skill + `omo_coordinate` run before any
   code write; the server refuses the first write until a plan step ran.
   `ask_question` only for genuinely ambiguous requests.
2. **Skill auto-triggering:** `matchSkillsForPrompt()` preloads the top 3
   matching skills' full instructions into context.
3. **Verify-then-fix:** after writing files, the server runs compile + lint +
   live-preview verification; errors go back to the model for repair (max 3
   repair rounds). A broken build is never presented as done.
4. **Reviewer pass:** OmO-style Architect → Executor → Reviewer — a second
   pass (code-review + security-audit skills) reviews the output before delivery.
5. **Failover:** quality-ordered multi-provider chain (see §6) — a failed model
   never stops the work.
6. **Short-brief discipline:** tool outputs truncated (~3000 chars); when the
   cheap tool-loop model hands work to Hydrogen it passes a ~200–300 token
   brief, never the full tool output.
7. **Bug-fix flow** (issue → fix → test → PR → CI → done): a failed build or
   found bug is filed as a GitHub issue (or logged in `lessons.md` when no repo
   is connected) → fixed → tested (`testing` skill: compile/lint/sandbox/
   preview) → reviewed (`code-review` + `security-audit`) → opened as a PR
   (`github_pull_request`) instead of a direct push when a repo is connected
   and the change is non-trivial → CI checked (`github_actions`) → only then
   presented as done. CI red = not done.
8. **Multi-agent team:** a build runs as Planner → Coder → Reviewer → Tester,
   sequential with short brief handoffs; cheap models for coder/tester,
   Hydrogen for planner/reviewer. Live status per agent in the UI.
9. **Learning from mistakes:** `data/lessons.md` — every fixed build failure
   is recorded (error + fix); the agent reads it at the start of every session.
10. **No silent failures (hardening, 2026-11-27):** an empty model reply is a
    failure, not a success — both agent loops throw on an empty final text, so
    the key/model chain rotates and, when exhausted, the user gets the plain-
    words error event instead of an empty reply. A 401/auth failure blacklists
    the **key**, never the **model** (the old code blacklisted the model, so
    four bad keys burned all four Gemini models and the next key got an empty
    chain — now fixed, with an explicit throw on an empty chain). A background
    job that ends in an error is marked `failed` with the error, never `done`
    with "Job finished.".

---

## 6. Model routing & failover — the chain (free-only)

### Tiers

| Tier | Model | Work |
|---|---|---|
| **0 — zero cost** | rule-based routing (local intent matcher) | Deterministic commands ("show file X", "list files", "git status") — **no model call at all** |
| **1 — cheap loop** | `gemini-3.5-flash-lite` first, then `gemini-3.1-flash-lite`, Groq `gpt-oss-20b`, OpenRouter `google/gemma-4-31b-it:free`, `nvidia/nemotron-3-ultra-550b-a55b:free`, `auto:fast` (500 RPD for Flash-Lite; 20 RPD each for 3.8/3.6 Flash, per Gemini project, published reference) | Tool calling, simple tasks end-to-end — **without Hydrogen** |
| **2 — planning** | Gemini 4 Hydrogen `high` (default knee) / `xhigh` (hard plans only) — or a free reasoning model via OpenRouter (verified live) | Plans, reasoning |
| **3 — coding** | Hydrogen across all 10 Gemini keys first → `gemini-3.8-flash` → `gemini-3.6-flash` → `gemini-3.1-flash-lite` → live-discovered OpenRouter free coding models (`google/gemma-4-26b-a4b-it:free`, `nvidia/nemotron-3-ultra-550b-a55b:free`, `google/gemma-4-31b-it:free`) → Groq free coding models (`openai/gpt-oss-120b`, `openai/gpt-oss-20b`) | Coding, debugging, final review |

**Pinned seed order (source of truth):** the chains above are the pinned
seeds in `server/agent/llmClient.ts` (`CHEAP_SEED`, `CODING_SEED`,
`PLANNING_SEED`), verified live before use and pinned by
`test-parallel-coder-failure.ts` / `test-escalation-openrouter.ts`. The
model that answers FIRST is what determines cost — if this section ever
disagrees with those seeds, the seeds + the chain tests win. Live
`/api/skills` + pool-status output is the other live source of truth.

**Escalation guardrail:** if the cheap loop model makes bad tool choices
(wrong tool/args, or the same call 3×), that step escalates to Hydrogen.
The UI usage display logs which tier served each step.

### Hydrogen-first key rotation (primary chain)

Quotas are **per Google Cloud project, not per API key** — multiple keys in one
project share one cap; keys from **different projects** multiply it. The user
has 10 keys from 10 separate accounts/projects. For coding, ALL requests go to
`gemini-4-hydrogen`, rotating round-robin across all 10 keys. One key's limit
ends → next key, **same model, zero quality loss**. Only when EVERY Gemini
key's Hydrogen quota is exhausted → `gemini-3.8-flash` (also key-rotated) →
OpenRouter/Groq free coding models (live-discovered, never hardcoded).

**Correction to earlier briefs:** Google publishes **no fixed free-tier numbers
for Hydrogen** — per-project limits vary and are shown at
aistudio.google.com/rate-limit. The agent treats limits as **OBSERVED**
(tracks 429s per key, backs off, rotates) rather than assumed. Flash-Lite's
published reference is 10 RPM / 250k TPM / 500 RPD.

### RPM vs RPD (per-minute vs daily)

- **RPM/TPM** is per project per model and resets every minute (rolling). An RPM
  hit is a seconds-long problem: on a 429 that is RPM/TPM, rotate to the NEXT
  key immediately — that key/project has its own fresh per-minute budget, so the
  request goes through with no wait. This is the first response to any 429.
- Only if **all** keys are 429 at the same moment: queue briefly and retry after
  the `Retry-After` value (or ~60s), then fall back to the next model tier.
- **RPD** lasts until midnight Pacific. A daily-limit 429 parks that model/key
  until midnight PT.
- The UI never shows a raw 429: "per-minute limit — retrying in Xs" vs
  "daily limit — resets midnight Pacific". TPM (tokens per minute) is a separate
  dimension — a single long request can hit TPM while RPM still has room; same
  rotation handling applies.

### Live discovery (never hardcoded)

The chain is fetched at boot and refreshed daily from FreeLLMAPI's catalog
(primary authority) and OpenRouter `GET /v1/models` (`:free` filter), ranked by
known capability per task, with dead/removed models dropped automatically.
Verified 2026-11-27: DeepSeek R1, Qwen3 Coder 480B and Llama 3.3 70B are **no
longer free** on OpenRouter; today's free leaders are NVIDIA Nemotron 3,
Gemma 4 and Particle-1 (agentic coding). Any model ID from an earlier brief
must be verified live before use — never assumed.

**Configured-provider seeding:** the live catalogs never list Gemini models
(Google serves them directly, not via OpenRouter's free list). When Gemini keys
are configured, Gemini's documented free models are added to the catalog
(source: `configured`); same for Groq's documented free models. Without a key
for a provider, its models never enter the chain. They are scored by the same
capability table, subject to the same paid/retired blocklist, and marked
unhealthy on 429 like any other model.

### Failover behaviour (measured)

- On 429 / quota-exhausted / 5xx / timeout → next entry in the chain, same
  task, same quality tier if possible. 429 honours `Retry-After`; the model
  gets a cooldown (~65s for RPM/TPM, until midnight PT for RPD) and the chain
  moves on.
- **Context handoff:** when switching models mid-task, the new model gets a
  compact brief (files written so far, top tool calls, last tool result) — it
  does not start cold.
- **Honest degradation:** if the chain falls to a weaker tier, the UI says so
  plainly — a weak-model result is never presented as top quality.
- **Measured (sandbox, 2026-11-27):** forcing the first chain model's quota to
  zero moves the chain to the next entry; RPM 429 → 65s cooldown with the
  friendly label; RPD 429 → parked until midnight PT (`dailyResetAt` set);
  `classifyRateLimit` distinguishes RPM/TPM/RPD from error text.
- **Silent-failure fix verified live (2026-11-27):** with dummy (invalid) keys,
  a chat turn used to end with `done` + empty text and no error — the user saw
  an empty reply. Root cause: a 401 blacklisted the *model*, four bad keys
  burned all four Gemini models, the next key got an empty chain, and the
  empty loop fell through to `done`. Fixed (401 blacklists the key only;
  empty chain throws; empty final text throws). Re-tested live: the same
  request now ends with the Bengali auth-error event, and a background job
  with dead keys ends `failed` with the same error.

### Coding benchmarks (vendor-reported — NOT independently verified)

Gemini 4 Hydrogen vs Gemini 3.8 Flash: Terminal-Bench 4.1 **57% vs 18.2%**;
FrontierCode **36.3% vs 18.7%**; Artificial Analysis index **51 vs 31**
(Hydrogen 54 at thinking xhigh). Planning: Hydrogen xhigh only for hard plans
(xhigh can cost ~2x tokens and sometimes hurts — never for routine steps);
alternative free reasoner via OpenRouter (verify live — DeepSeek R1 free
status changes often; it was **not** free on OpenRouter as of 27 Nov 2026);
fallback `gemini-3.8-flash` for planning, `google/gemma-4-31b-it:free` for fast
planning with 1M context.

### Gemini — included vs excluded (free tier only, no card, no billing)

- **Included (verified live via the models API):** `gemini-4-hydrogen`,
  `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite`,
  `gemini-3.1-flash-lite`, `gemini-2.5-pro` / `gemini-2.5-flash` /
  `gemini-2.5-flash-lite` (where still served), Gemma models.
- **Excluded — paid-only:** `gemini-4-argon`, `gemini-4-neon`,
  `gemini-4-carbon`, `gemini-3.1-pro-preview`, Nano Banana image models, Veo
  video, Omni Flash, Lyria. A call to one would fail without billing, so they
  never enter the chain.
- **Excluded — retired:** `gemini-3.7-flash`, `gemini-3.5-flash` (deprecated
  8 Oct 2026, routed to 3.6/3.8 Flash).
- Live discovery decides — never hardcode the list.

### Why it beats Pro (honest)

Pro = one provider, one frontier model, one limit — when it hits, work stops
or throttles. This system = three providers (Gemini + Groq + OpenRouter), many
good models, quotas that stack (10 Gemini projects + Groq + OpenRouter), plus
120 tools, 674 skills, plan-first, verify-then-fix loops, memory — at $0.**Honest limit:** raw single-model frontier capability (paid Argon/Pro) is
still above any single free model. The win is system-level: more total daily
work, no single point of failure, and the agent loop.

---

## 7. Intent gate — tools/code ONLY when the message needs it

Before the agent loop, a lightweight gate decides:

- **CASUAL** (greetings, thanks, questions about the agent, general chat,
  "how are you", explanations) → answered **directly** with the fast model.
  **No tool calls, no code written, no agent loop.**
- **TASK** (build/fix/search/deploy/file work, anything needing a tool or
  code) → full agent loop with tools.
- The gate is **cheap**: a local keyword/intent check first (English +
  Bengali); only if unclear, **one** fast-model call — never a full agent run
  just to decide. Never write code "just in case" or call tools speculatively;
  if the user only asked a question, answer the question.

---

## 8. Token discipline & transparency (tool calling costs API usage — yes)

Tool calling costs LLM API usage in three ways: (a) all tool schemas are sent
as input tokens on **every** model call; (b) each tool round-trip is an extra
request against RPM/RPD; (c) tool results come back as input tokens. The tool's
own execution (file read, grep) costs **no** LLM tokens — only the model
conversation does.

Mitigations: truncated tool outputs, short-brief discipline, plan-first,
intent gate (casual chat uses no tools), Tier 0 rule-based routing, Tier 1
cheap loop.

**Usage display:** the UI shows live token/request usage per task (requests,
input/output tokens, which model served each step) under each reply, plus the
Dashboard → Usage tab (per-model totals, cost always $0.00). Remaining
free-tier headroom per key is shown from **observed** 429s, never from assumed
numbers.

**Zero-cost tool layer:** deterministic commands are routed by a small local
intent matcher with **zero API calls** ("show file X" → `view_file` directly;
"list files" → `list_dir`; "git status" → direct). Tool outputs the user just
saw are served from a short-lived cache (server/agent/directTools.ts).

**Build cache:** an exact repeat of a build prompt (same normalised prompt +
requested model + task) serves the stored site + reply from
`data/build-cache.json` with **zero model calls** — the intent gate and the
router are never reached (server/agent/buildCache.ts). The Live Preview shows
a "⚡ Cached build" label and a "Rebuild anyway" button that bypasses the
cache and builds fresh. Bounds: max 50 entries (oldest-served evicted first),
entries expire after 7 days, builds over 2 MiB of HTML are not stored.
Tool results the model doesn't need to **see** (file contents, search
results, build logs) go straight to the UI without being fed back to the
model. Tool results are **cached** (same file/search twice → cached result,
no model call). File ops, git status, list/grep, deploy triggers run as code
and report to the UI directly.
**Honest limit:** API cost can be cut ~80–90% for tool work this way, but not
to absolute zero — whenever the model must read a tool result to write an
answer, that call costs tokens. Design goal: no model call unless a model is
actually needed.

---

## 9. GitHub — one-click connect, push, deploy

### Connect GitHub (one-time setup, then one-click everything)

AI Studio ships Google's own OAuth App pre-registered, so its flow needs no
setup. For this agent, **one** 2-minute step is needed first — either:

1. **OAuth App (recommended):** github.com → Settings → Developer settings →
   OAuth Apps → New OAuth App. Homepage URL = the service URL. Authorization
   callback URL = `<service-URL>/api/github/oauth/callback`. Copy the Client ID
   + Client Secret into env `GITHUB_OAUTH_CLIENT_ID` /
   `GITHUB_OAUTH_CLIENT_SECRET` and restart. Then the "Connect GitHub" button
   starts the authorize flow; the token is stored **encrypted server-side**
   (AES-256-GCM), never in code/logs/chat/UI. When cloud storage is
   configured (Firebase, §8) the token persists in Firestore across
   redeploys; without it the token lives on local disk and a redeploy wipes
   it — reconnect once after enabling cloud and it persists from then on.
2. **PAT fallback:** if no OAuth App is configured, the same button offers a
   one-time Personal Access Token paste (fine-grained, **repo** scope), stored
   encrypted the same way.

Once connected, the UI shows **connected as @username** + Disconnect (which
actually revokes the OAuth token / deletes the stored token). "Push to GitHub"
is one click: create the repo if needed + push the current project
(`github_push` implementation).

**Multi-user:** each browser that pairs with the site gets its own GitHub
connection. Pairing (`POST /api/auth/pair`) mints a per-browser id
(`nexus_pair_id` cookie) and that browser's token lives in its own slot
(Firestore `nexus_users/{uid}/githubTokens/{pairingId}` or
`data/github-token-{pairingId}.enc.json`); deploys always push with the
current browser's token — one user's token is never used for another's
deploy. Browsers paired BEFORE this change have no pairing id and keep
using the legacy/default token, as do Bearer-only API clients (the app).
A browser paired after the change must Connect GitHub once in that
browser. Disconnect deletes only that browser's token (after revoking
it at GitHub).

### Connect repo & open draft PR (Part A)

In the Keys tab, under the GitHub block (below the Connect GitHub
button), **Connect repo & open draft PR** turns a repo into a draft
pull request in one click. Enter `owner/repo`, an optional issue
number, and what the agent should do (e.g. "fix the login bug") — the
UI previews exactly what will happen **before** anything runs: the
repo, the derived branch name, and the draft PR title. On click the
agent clones the repo, does the task on a new branch (never
main/master), and opens a draft pull request onto the repo's
default branch. The repo is added to the GitHub allow-list
automatically when missing, and the button stays disabled until
GitHub is connected. **Known limit:** the repo-work clone auth fix
shipped at `d03970c` (installation-token mint fallback + retry-bare on
auth failure in the import path); the end-to-end draft-PR live proof
against real GitHub is still pending.

### Deploy button (one click)

Build the current project → push to the GitHub repo → trigger the Render
deploy via `RENDER_DEPLOY_HOOK_URL` → show live deploy status + the final live
URL. If the deploy hook is not configured, the button says **exactly** what
one-time setup is still needed (create the Render service once from the repo)
instead of pretending to deploy. First-time Render service setup is a one-time
manual step; after that, one click deploys.

---

## 10. PWA — Install App button

The UI is a proper installable PWA: valid `manifest.webmanifest` (name,
short_name, start_url, display standalone, theme_color, 192×192 + 512×512
icons incl. maskable), a registered Service Worker (vite-plugin-pwa,
generateSW), and a working **Install App** prompt/button
(`beforeinstallprompt` → `prompt()` + `userChoice`, installed-state detection,
iOS/Android guide modals). If the browser does not support the install prompt,
it shows the manual steps (browser menu → Install / Add to Home screen)
instead of a dead button. No native Android app in this build.

---

## 11. Firebase — one-click backend (frontend-only by default)

**Backend rule (user rule, enforced in the system prompt + planning skill):**
default builds are **FRONTEND-ONLY** (HTML/CSS/JS/React — no Auth, no
Firestore, no Firebase wiring, no backend code). The agent does **no** backend
or Firebase work unless the user explicitly asks for backend or Firebase work.
Do not add Firebase "just in case". If a request implies backend needs (login,
saving user data, orders) but the user did not say backend/Firebase, **ask
once** whether to add Firebase, then proceed only on yes.

**When backend work IS asked for, Firebase is the DEFAULT backend** — and the
built app talks **Firebase-direct**: browser → Firebase Auth + Firestore +
Storage + Hosting. **No Express server** for most apps (login, data, files,
hosting).

**Express ONLY on explicit request:** never add an Express server to a built
app unless the user says the word "Express" (or asks for a custom Node/Express
server). If server logic is needed and the user did not ask for Express, prefer
Firebase Cloud Functions first, and ask before adding any server. (Cloning a
repo that already contains Express is different — leave its code as-is.)
The **agent itself** runs on Express — that is the agent's backend, not the
built app's. The built app and the agent are different things.

**Firebase one-click:** the "Connect Firebase" button (one-time) + "Add
Firebase to this project" (one click per project: wires the Firebase SDK +
Auth + Firestore code into the built app, can deploy to Firebase Hosting).
**Honest one-time setup:** the agent cannot create a Firebase project inside
the user's Google account by itself. First time, the user connects once —
paste the Firebase web config / google-services.json (stored encrypted, never
in code/logs; the config is validated and the key is tested via an Identity
Toolkit probe before storing) or via Google authorize. After that single
connect, every project gets Firebase in one click. Free Spark plan, no card.
Connected status (project id) is shown in the UI. The Firebase API key is
never printed or logged. Hosting deploy needs the one-time
`FIREBASE_TOKEN` (`npx firebase-tools login:ci`).

---

## 12. Memory — the agent REMEMBERS (unlike AI Studio)

The model itself is stateless — memory comes from the system:

1. **Projects persist:** built sites stay in `projects/<session>/` on the
   server and are listed in the Dashboard → Projects (reopen, continue, edit,
   redeploy). Never lost when the chat closes.
2. **Chat history persists per session** (JSON on the server, `data/chats/`):
   reopening a past chat restores the full conversation; the agent continues
   where it stopped. (The client also keeps sessions in IndexedDB.)
3. **User memory file:** `data/memory.md` — durable facts, preferences,
   decisions (name, language Bengali, free-only rule, key count…). The agent
   reads it at the start of every session and updates it when the user states
   a durable fact (`save_memory` tool). Plain text, inspectable.
4. **Context handoff on model switch:** when failover changes the model
   mid-task, a compact summary of the conversation + plan is passed on.
5. **Honest limit:** memory lives on the **server** — on Render it persists
   across devices; on Termux it lives on the phone only. If the server is
   wiped/redeployed with ephemeral disk, memory is lost unless backed up —
   **GET /api/backup** downloads a ZIP of memory + chats + projects.

---

## 13. Power-ups

1. **Multi-agent team** — Planner → Coder → Reviewer → Tester (sequential,
   short briefs; cheap models for coder/tester, Hydrogen for planner/reviewer;
   live status in the UI). 4 roles, 1 active at a time.
2. **Vision — build from image:** the chat accepts an image upload
   (screenshot/design, client-downscaled to ≤1024px JPEG). A vision-capable
   free model (Gemini Flash/Hydrogen, multimodal, free tier) describes the
   design and the agent builds a site matching it. The uploaded image is shown
   in the conversation. Free only, no paid vision API.
3. **Learning from mistakes:** `data/lessons.md`, read at the start of every
   session; every fixed build failure is recorded (error + fix).
4. **Background / scheduled jobs:** say "build this by morning" — the job is
   queued (Dashboard → Jobs), the agent works in the background, the UI shows
   status + the preview on completion. **Honest limit:** on Render free the
   service sleeps after 15 min idle (no keep-alive pingers — §18), so long
   jobs belong on Termux or must tolerate sleep/wake.
5. **Voice input (Bengali first):** push-to-talk in the PWA — the browser's
   built-in speech recognition (`bn-BD`) where available, otherwise free Groq
   Whisper (`/api/voice/transcribe`, `whisper-large-v3-turbo`, language
   auto-detected — no `language` param is sent).
   The agent replies in text.

---

## 14. Website search, build-from-link, languages

- **Website search:** yes — `search_web` + `read_page` tools work (search the
  web, fetch and read pages), reachable in the agent loop.
- **Build a similar site from a link:** yes — user gives a URL → `read_page`
  fetches it (`browse_task` for JS-heavy pages) → the agent analyses
  layout/sections/style → builds a **SIMILAR** site. **Rule: inspired-by with
  FRESH content** — never copy the site's copyrighted text, images, logos or
  branding, and never claim to copy its private source code (only the public
  rendered page is visible). Login/paywalled pages cannot be cloned.
- **Languages:** primary — HTML, CSS, JavaScript, TypeScript, React
  (Vite + React 19 + Tailwind), Node/Express backends, PWA. Also Python and
  other general languages on request via the code tools. **Default for
  websites is the React/Vite/TS stack.**

---

## 15. AI-Studio parity — what is implemented, what is partial

| Feature | Status |
|---|---|
| GitHub import (clone any public repo, inspect, boot/work on it) | **Done** — `github_import` tool + `github-import-migration` skill |
| Multi-file projects (many files, folders) | **Done** — file tools + `multi-file-context-diff` skill |
| One-click deploy (push → Render hook → live URL) | **Done** — Deploy button + `deploy_site` tool |
| Code execution sandbox (test code before presenting) | **Done** — `code_execution_sandbox` (JS/TS/Python/bash) |
| Live preview with edit loop | **Done** — preview + `replace_file_content` surgical edits |
| Per-task model routing via FreeLLMAPI | **Done** — §6 (coding/planning/chat/cheap profiles) |
| GitHub one-click connect (OAuth + PAT) | **Done** — §9 |
| Firebase one-click | **Done** — §11 |
| Memory (projects/chats/memory.md) | **Done** — §12 |
| **Gap that cannot be closed** | The raw model is free-tier (no Gemini Pro/paid frontier model). Parity is at **workflow/system level** — tools, verification, preview, deploy — not raw model capability. |

---

## 16. Verified vs NOT verified (2026-12-02 snapshot; re-checked 2026-12-10; deploy/test infra re-checked 2026-12-14)

> This section is a dated snapshot — `npm test` (the full suite, every
> `server/agent/__tests__/test-*.ts` and `src/lib/__tests__/test-*.ts`
> file plus the `scripts/*-proof.mts`
> proofs and `scripts/verify-templates-step11.ts`) is the living
> verification record. Bullets without a marker
> were true on 2026-12-02; bullets marked **[re-checked 2026-12-10]**
> were re-verified on 2026-12-10. The keyless free-lane tier
> (24 lanes, no turn limit) and the Node 24.22.1 pin shipped in
> code after that snapshot — live proof on Render is still owed
> (owner batch test), so they are NOT claimed verified here. `server/agent/__tests__/test-readme-counts.ts` fails if
> the skill/tool counts in this README drift from the live registry.

**Verified:**
- **[re-checked 2026-12-10]** `npx tsc --noEmit` — 0 errors. `npm run build` — OK (PWA precache 22 entries; precache shape changed 2026-12-14 to the entry+vendor closure, guarded by scripts/check-precache.mjs in CI).
- **[re-checked 2026-12-10]** Server boots (`node dist-server/server.js` — plain Node, not tsx); `/api/health` OK; `/api/skills` → **670 skills / 120 tools** (102 in the model-facing allow-list).
- **[re-checked 2026-12-10]** Live discovery: catalog refreshes from OpenRouter (10 free models —
  re-checked live 2026-12-10: 10 :free ids; muse-ember-1.1:free is new,
  particle-1:free + ernie-5.5-flash-preview:free are absent again,
  toolcall:free left the picker); muse-ember-1.1:free is a LIMITED-TIME
  free promo — its free window ends 11:59pm PT 15 Dec 2026 (then $0.07/M
  input / $0.35/M output), and only the :free id is ever used: when it
  leaves the live list the catalog refresh prunes it and no paid call is
  ever made. OpenRouter :free caps with no purchase are 20 req/min and
  50 req/day per account across all :free models (shared pool, enforced
  in the chain); with Gemini keys configured the
  coding chain starts with `gemini-4-hydrogen`
  (catalog 22 = 10 OpenRouter + 12 configured); 10/10 dummy Gemini keys live
  in pool-status with **no key values leaked**.
- Failover math (33/33 direct tests): intent gate (casual/task, incl. combined
  Bengali greetings), Tier-0 direct tools (list/show/git/projects), offline
  Nexus tools (RAG, grep, API catalogs, Desh number/date/tax, vector store),
  GitHub tools without a token (clean errors / public reads), RPM → 65s
  cooldown, RPD → parked until midnight PT, forced-zero → chain moves on.
- Hardening tests (8/8): `git_status`, `git_diff`, `read_multiple_files`,
  `compute_file_diff` (via `detect_secrets` path), `plan`, `manage_task`,
  skill triggers for `accessibility` + `performance-optimization`.
- Security fixes verified live: GET `/api/secrets` returns **no raw key values**
  (14 keys, masked only); POST `/api/github/sync` returns 403 disabled by
  default (it force-pushes the service's own code — re-enable only with
  `ALLOW_GITHUB_SYNC=true`); Firebase bad key → 400 validation error; Firebase
  status never returns an apiKey.
- Silent-failure fix verified live (see §6): dead keys → Bengali auth-error
  event (was: empty `done`); dead-key background job → `failed` with the error
  (was: `done` / "Job finished.").
- Voice without a real Groq key → clean `{"error":"Invalid API Key"}`.
- `web_search` → live web results with source URLs (worker multi-provider chain → SearXNG → DuckDuckGo → Wikipedia); `read_page` example.com →
  correct text; `browse_task` without a worker → clean not-configured error.
- Deploy without a token → `setup-needed` with exact steps. GitHub connection
  → `{"connected":false}`. Backup ZIP downloads (200).
- PWA: homepage 200, manifest valid (standalone, icons 192/512/maskable),
  `/sw.js` 200, icons 200.
- Secret sweep: clean (only a masked UI placeholder string, no real key material).
- No `.env` file exists in the staging dir (only `.env.example`) — no key
  values are stored anywhere in the repo.

**NOT verified (needs the user's keys + a live deploy):**
- No live end-to-end "make me a shop website" run with a real LLM in this
  sandbox — it has no real provider keys (dummy keys only). The chain, tools
  and UI are proven; a real model call is not. (Live builds ARE documented
  in the repo itself — e.g. `test-parallel-coder-failure.ts` documents a
  live 2026-12-02 dashboard build and `test-resolve-safe-path.ts` a live
  fresh-chat re-proof — but neither is a full shop build from this sandbox.)
- Render deploy not applied (the operator deploys from the repo).
- Termux run not executed on the phone.
- Image generation via the router not live-tested; Firebase Identity Toolkit
  probe unproven from this sandbox (Google APIs unreachable here — the probe
  stores with a warning when unreachable; format validation is proven).
- Live AI answers need the user's keys entered in the dashboard Keys tab
  (he enters them himself in the morning).

---

## 17. Files changed vs upstream Nexus-hi (summary)

- `server/agent/` — the agent, moved from `server/` (merge layout).
- `server/router/` — new embedded router (keys/providers/index + NOTICE.md).
- `server.ts` — router mount + GitHub OAuth/deploy/memory/chats/projects/
  backup/jobs/voice/router-dashboard endpoints + startup inits.
- `server/agent/apiOrchestrator.ts` — freellmapi provider now defaults to the
  embedded router; intent gate, Tier-0 direct commands, memory/lessons,
  usage ledger, team status events, tiered routing, key rotation, RPM/RPD
  handling, 10-key pool, model-chain failover.
- `server/agent/llmClient.ts` + `modelChain.ts` — live discovery, quality-
  ordered chains, configured-provider seeding, blocklist (paid/retired),
  cooldowns, Retry-After, honest degradation.
- `server/agent/nexusTools.ts` — 41 Nexus tools (incl. 4 new GitHub tools +
  extended `github_issues`); `server/agent/githubAuth.ts`,
  `githubPush.ts`, `deployService.ts`, `browserWorker.ts`, `nexusStore.ts`,
  `googleApis.ts`, `firebaseConnect.ts`, `intentGate.ts`, `directTools.ts`,
  `memory.ts`, `usage.ts`, `lessons.ts`, `vision.ts`, `jobs.ts`.
- `src/components/` — GitHubConnectButton, DeployButton,
  FirebaseConnectButton (+AddFirebaseButton), Dashboard, VoiceInput,
  TeamStatus; App + coder-view headers wired; `src/lib/gemini.ts` SSE
  (usage/agent_status/image).
- **Hardening (2026-11-27, after the merge):** `server.ts` — GET `/api/secrets`
  no longer returns raw key values; `/api/github/sync` disabled by default
  (`ALLOW_GITHUB_SYNC=true` to re-enable); `runJobTurn` rejects on an `error`
  event so failed jobs are `failed`, not `done`. `server/agent/
  apiOrchestrator.ts` — 11 more tools in the allow-list (81 total); empty
  model reply throws (both loops); 401 blacklists the key, never the model;
  empty Gemini chain throws; casual path errors on an empty direct answer;
  `list_skills` count is registry-generated. `server/agent/geminiService.ts` —
  `read_skill` description generated from the registry; `install_applet_
  dependencies` takes an optional project path. `server/agent/skillsRegistry.
  ts` — 2 new skills (`accessibility`, `performance-optimization`).
  `schedule` tool — its implementation only returned a message and set no
  timer; it now stores a real reminder in the Nexus store and the scheduler
  fires it when due (verified live: a 3s timer fired). It stays out of the
  model-facing allow-list — the model uses `remind` + `queue_job` for
  scheduling instead.
- `render.yaml` (two-service Blueprint — §18), `.env.example`, `.gitignore`
  (`data/`),
  `LICENSE` (MIT), `manifest.webmanifest` (PWA, verified).

---

## 18. Two-service deployment (optional) — API + worker

> **Status:** this section documents the intended deployment. It is **not**
> a claim that the split has been live-verified — live proof (a real build
> turn and an MCP turn routed through the worker on Render) is still owed
> and belongs in §16 only once it has actually happened.

The default is still **one process** (§1): Termux, localhost, and a single
Render service run everything, unchanged. The two-service split is an
optional Render-only layout for the free tier's 512 MB per instance: the two
memory peaks — build verification (the `tsc`/`npm` subprocess tree) and MCP
server child processes — move to a second free instance **in the same Render
account/workspace**, so neither peak can OOM the service that holds your
chat, sign-in, and keys. Do not create a second Render account to harvest
another free-hours pool — that is quota evasion and risks both accounts.

```
┌─────────────────────────────┐        ┌─────────────────────────────┐
│ API service (existing)      │  HTTPS │ Worker service (already     │
│ chat UI + PWA, sign-in,     │ ─────► │ created manually 2026-12-13,│
│ key pools, coders, live     │ secret │ not yet Blueprint-linked)   │
│ call, chats/projects state, │ header │ build verify subprocesses   │
│ embedded router             │ ◄───── │ (tsc / build / test /       │
└─────────────────────────────┘ result │ script) + MCP server        │
   stateful, holds all secrets        │ execution                   │
                                      └─────────────────────────────┘
   stateless; no app secrets at rest (shared secret only)
```

| | API service | Worker service |
|---|---|---|
| Build | `npm ci --include=dev && npm run build:api` | `npm ci --include=dev && npm run build:worker` |
| Start | `node --max-old-space-size=256 --max-semi-space-size=8 dist-server/server.js` | `node --max-old-space-size=256 --max-semi-space-size=8 dist-server/worker.js` |
| Health check path | `/api/health` | `/internal/health` |
| Role env | `SERVICE_ROLE` = `api` | `SERVICE_ROLE` = `worker` |

- **One repo, one push, both services.** The API service keeps its existing
  name, URL, and health check (`/api/health` — never point it at
  `/internal/*`); the worker's health check is `/internal/health`, which is
  only valid once worker-role code serving that route is deployed.
- **What crosses the wire:** verify requests (project files in, exit code +
  capped stdout/stderr out) and MCP list/call requests. Turn ownership,
  background jobs, refresh/leave-and-return, and the live call stay on the
  API end-to-end — the worker holds no turn state, no chats, no projects.
- **Worker surface:** in worker role the only public route is
  `GET /internal/health` (ok/role only, no data). The verify/MCP routes
  require the shared-secret header and refuse every call without it;
  everything else (UI, `/api/*`, auth) returns 404 on the worker.
- **Secret-free worker:** no Firebase, key-pool, GitHub, router, or provider
  env vars are set on the worker (see the env table below). Generated code
  executes there during verification, so this is also an isolation
  improvement over single-service. MCP credentials are sent per call over
  TLS, used only as the child process's spawn environment, and never stored
  or logged on the worker.
- **Fallback, not failure:** if the worker is asleep, unreachable, or errors,
  the API retries within a bounded wake budget and then runs verify/MCP
  **locally**, exactly as in single-service mode. A worker outage makes
  builds slower and brings the memory peak back — it does not lose turns.
- **Sleep and hours (honest):** both free instances sleep after ~15 min idle
  (~1 min wake), and the 750 free instance-hours/month are **shared** across
  both services — not 750 each (build minutes and outbound bandwidth are
  shared too, and one push now builds twice). The worker only wakes when a
  turn needs verify/MCP. **No keep-alive pingers on either service, ever:**
  two always-awake services need ~1,440 h/month and would exhaust the shared
  pool around mid-month, after which Render suspends free services until the
  next month and the whole site goes down. Normal bursty use is what makes
  this fit the free tier; check workspace usage in the Render dashboard.

### Env vars for the split (names only — values live in the Render dashboard)

| Variable | API service | Worker service | What it is |
|---|---|---|---|
| `SERVICE_ROLE` | set (`api`) | set (`worker`) | Selects the role. Unset defaults to `all` — today's single-process behaviour. |
| `WORKER_URL` | set (already, in dashboard) | **never set** | Base URL of the worker service (https, no path; use the hostname Render actually assigned). This is the on-switch: unset = local execution. Already set on the API service (2026-12-13); on a fresh setup set it **last**, only after the worker is deployed and healthy. |
| `WORKER_SHARED_SECRET` | set | set (same value) | Random secret (≥32 chars) authenticating API→worker calls. Generate it yourself, enter the identical value on both services in the dashboard, never put it in code, chat, or logs, and never let a Blueprint `generateValue` mint it (a fresh value per service would desync auth). |
| `WORKER_TRUST_PROXY` | **never set** | set (`render`, in `render.yaml`) | Worker rate-brake proxy trust: with `render`, the brake keys on the proxy-appended last `X-Forwarded-For` entry; unset, it keys on the socket address (one shared bucket behind Render's proxy — fail-safe, just coarser). Yaml-only until the adopting sync or a manual dashboard add. |
| `NODE_ENV` / `NODE_VERSION` / `NODE_OPTIONS` / `MALLOC_ARENA_MAX` / `MALLOC_TRIM_THRESHOLD_` | as today | set | Runtime/memory tuning for the worker, mirroring the API service's settings (see `render.yaml`). |

Everything already on the API service stays there and is **not** copied to
the worker — in particular no `KEY_POOL_ENCRYPTION_KEY`, `SERVER_AUTH_TOKEN`,
Firebase, GitHub, browser-worker, or provider key vars.

### Order of operations (dashboard reality, 2026-12-13)

The worker **already exists** — created manually in the dashboard in the
same account/workspace (free plan, same repo and branch), and the API
service **already has** `SERVICE_ROLE=api`, `WORKER_URL`, and
`WORKER_SHARED_SECRET` set there. **Do not create another worker** — a
second one burns the shared 750 hours and is exactly what the adopt
warning below exists to prevent. Two dashboard settings still differ
from the table above until the adopting sync (or a manual mirror): the
worker start command is still `server.js` (yaml: `worker.js`) and its
health check is still the dashboard default (yaml: `/internal/health`);
`MALLOC_TRIM_THRESHOLD_` and `WORKER_TRUST_PROXY=render` are likewise
yaml-only for now.

1. **Before pushing this code: turn Blueprint Auto Sync OFF** (see the
   adopt warning below), so the push cannot trigger an unreviewed sync.
2. **Push.** Both services auto-deploy from the same repo. Until the
   worker redeploys with worker-role code, the API's health preflight
   sees a non-worker answer and falls back to local execution without
   sending the secret — a benign intermediate state, not an outage.
3. **Verify both services** after the deploy: API healthy on
   `/api/health`; worker `/internal/health` answers ok with role
   `worker` (once its start/health settings match the table), its
   internal POST routes refuse calls without/with a wrong secret, and
   `/` plus `/api/health` return 404 there. From then on verify and MCP
   route to the worker, with local fallback on failure.
4. **Adopt-sync per the warning below** (manual sync, read the diff
   first) to bring the worker's start/health/env in line with
   `render.yaml` — or mirror those settings by hand in the dashboard
   and keep managing it there. Either way, confirm afterwards that no
   second worker service exists.

### Blueprint adopt warning — read before the first sync

`render.yaml` declares both services, but the worker was **created manually
in the dashboard and is not yet Blueprint-linked**. Declaring it in the
Blueprint is meant to make the next sync *adopt* that existing service —
only safe if the sync diff shows exactly that:

1. **Turn Auto Sync OFF first** (Blueprint → Settings), before this
   `render.yaml` first reaches the linked branch, so a push cannot sync
   unreviewed.
2. **Trigger a manual sync and read the diff before applying.** Proceed
   only if the worker shows as an **update/adopt of the existing service**
   (same service, same URL afterwards), the API service keeps its dashboard
   `SERVICE_ROLE` / `WORKER_URL` / `WORKER_SHARED_SECRET` values, and no
   secret is re-prompted with a new value.
3. **If the diff proposes creating a new worker service, abort the sync —
   do not apply it.** A duplicate second worker burns the shared 750 hours,
   `WORKER_URL` would still point at the manual one, and a secret prompt
   risks desyncing auth. Keep managing the worker by hand in the dashboard
   (mirroring `render.yaml`) until adoption can be verified.
4. After any sync, verify the worker URL is unchanged, no second worker
   service exists (delete any duplicate before it burns free hours), and
   both health paths still answer. Literal `value:` vars in `render.yaml`
   overwrite dashboard edits on sync; `sync: false` vars are prompted
   for / preserved — config changes go in `render.yaml` first, dashboard
   second, and the two must match. Never rename either service: the
   hostname changes and `WORKER_URL` breaks silently behind the fallback.

### Local / Termux — single process stays the default

Nothing to configure: with `SERVICE_ROLE` and `WORKER_URL` unset, the server
runs in `all` role and verify/MCP execute in-process, exactly as before the
split existed. `npm run dev` on localhost or Termux is unaffected.

### Rollback (env-only, no code change)

1. **Disable the split:** unset `WORKER_URL` on the API service and save.
   The API restarts into local execution — single-service behaviour.
   `SERVICE_ROLE` and `WORKER_SHARED_SECRET` may stay set; without
   `WORKER_URL` they are inert.
2. **Full revert:** also unset `SERVICE_ROLE` on the API (defaults to `all`),
   then suspend or delete the worker service (prefer suspend — recreation
   means re-entering the secret). It is stateless, so nothing is lost. No
   code revert is needed — the split code with no `WORKER_URL` is
   behaviour-identical to the pre-split server.
3. **Secret rotation:** unset `WORKER_URL` first, generate a new secret, set
   it on **both** services, then re-set `WORKER_URL`. The mismatch window is
   covered by local fallback. If a secret or payload ever went to the wrong
   host, rotate the secret and any MCP credentials that transited.

---

*Free-only. No paid API anywhere. No secrets in code — keys come from env vars
or the dashboard at runtime. The parent agent owns user communication; this
repo is the staged service, not yet deployed.*
