# MCP servers

MCP (Model Context Protocol) servers give the site agent extra tools:
GitHub and Supabase for live project work, Context7 for up-to-date
library docs, Sequential Thinking for step-by-step reasoning, Stripe
for payments, Sentry for error tracking, Google Search Console for
SEO data, Railway for deploys, and Gemini API Docs for official
Gemini API documentation search. Manage them in the **Keys tab →
MCP Servers** section. The client core that spawns the servers lives
in `server/mcp/`; this page covers the config surface and the safety
defaults that ship with it.

## Servers

| Server | What it does | Credential (exact field names) |
|---|---|---|
| `github` | Read/write repos, issues, pull requests | None stored — uses the connected GitHub account (OAuth) |
| `supabase` | Query/manage the Supabase project (tables, SQL, auth) | `accessToken`, `projectRef` |
| `context7` | Up-to-date library documentation for the coder | None |
| `sequential-thinking` | Step-by-step reasoning for planning/debugging | None |
| `stripe` | Customers, payments, invoices, subscriptions, refunds | `apiKey` (restricted key `rk_…`) |
| `sentry` | Read-only error tracking (issues, events, traces, monitors) | `accessToken`, `host` (self-hosted only) |
| `search-console` | Search performance + URL inspection, read-only | `clientId`, `clientSecret`, `refreshToken`, `siteUrl`?, `siteUrls`? |
| `railway` | Deploy/manage Railway projects, services, variables | `apiToken` |
| `gemini-docs` | Official Gemini API documentation search (`gemini_search_docs`, `gemini_get_doc`), read-only | None — keyless public https endpoint |

**Figma is NOT in the table — see "Figma: not added" below.** The
official Figma Dev Mode MCP server is HTTP-only (and needs the
desktop app / a Figma token), so no Figma server ships. `gemini-docs`
is the one HTTP-transport exception: a fixed public https endpoint
(`https://gemini-api-docs-mcp.dev`, Streamable HTTP) that is keyless
and read-only. The client refuses to start any http def that is not
read-only + keyless + non-owner-only, never attaches credentials to
it, and does not follow redirects across origins — see
`server/mcp/servers/gemini-docs.ts`. Every other server is stdio.

## How to enable

- **Dashboard (Keys tab → MCP Servers):** sign in with Google, flip a
  server's toggle on. Supabase needs its access token + project ref
  entered there (password field; the token is never shown back — only
  "set / not set"). Stripe needs its restricted API key (`rk_…`,
  created in the Stripe dashboard under Developers → API keys → Create
  restricted key, with the Agent tag and read permissions at minimum —
  full secret keys are refused from 2027-01-11). Sentry needs a User
  Auth Token (sentry.io → Settings → Account → API → Auth Tokens,
  `sntryu_…`, or a 64-hex legacy token; free Developer plan, $0
  forever). Search Console needs a Google OAuth client ID + secret +
  refresh token with the `webmasters.readonly` scope — create them once
  in Google Cloud Console (a new OAuth client, not the site's existing
  Google OAuth, whose scopes are fixed at consent time). Railway needs
  an API token (railway.com → Account Settings → Tokens). GitHub shows
  the GitHub connection status with a **Connect GitHub** button that
  starts the existing OAuth flow; no token field is offered for GitHub.
- **Render env vars (server-side defaults, owner-only use):**
  `SUPABASE_ACCESS_TOKEN` + `SUPABASE_PROJECT_REF` count as configured
  Supabase credentials when nothing is stored; `STRIPE_SECRET_KEY`,
  `SENTRY_AUTH_TOKEN` (+ optional `SENTRY_HOST`), `GSC_CLIENT_ID` /
  `GSC_CLIENT_SECRET` / `GSC_REFRESH_TOKEN` (+ optional
  `GSC_SITE_URL` / `GSC_SITE_URLS`), and `RAILWAY_API_TOKEN` do the
  same for their servers; and `MCP_<SERVER>_ENABLED`
  (`MCP_GITHUB_ENABLED`, `MCP_SUPABASE_ENABLED`,
  `MCP_CONTEXT7_ENABLED`, `MCP_SEQUENTIAL_THINKING_ENABLED`,
  `MCP_STRIPE_ENABLED`, `MCP_SENTRY_ENABLED`,
  `MCP_SEARCH_CONSOLE_ENABLED`, `MCP_RAILWAY_ENABLED`,
  `MCP_GEMINI_DOCS_ENABLED`, `1`/`0`)
  overrides the default on/off state. Unset, Context7, Sequential
  Thinking and Gemini Docs default on; GitHub, Supabase, Stripe, Sentry, Search
  Console and Railway default off (each defaults on when its token
  env var is set).

Config is stored per user in Firestore at
`nexus_users/{uid}/mcp/{serverId}` (`{ enabled, credentials?,
allowedRepos?, writeEnabled? }`).

## Write defaults — default-deny, explicit opt-in

The write-capable servers ship **write-disabled until the owner
explicitly allows writes**. Reads always work (when the server is
enabled); writes do not, until configured:

- **GitHub — repo allow-list.** Write tools
  (`create_issue`, `push_files`, `merge_pull_request`, …) run only
  against a repo in the allow-list, and the call is refused at call
  time otherwise. The list is the per-user config (`allowedRepos` on
  the `mcp/github` doc, edited in Keys → MCP Servers) plus the server
  env `GITHUB_MCP_ALLOWED_REPOS` (comma-separated `owner/repo`).
  **With no list at all, every GitHub write is refused.** Reads are
  unaffected. `create_repository` is always refused — it names no
  existing repo, so it can never be allow-listed; create repos
  outside the agent.

  **"Connect repo" (Keys → MCP Servers → GitHub).** Connecting a repo
  is two things, and nothing else: the GitHub OAuth connection (the
  agent acts as your GitHub account — "Connect GitHub" above the list)
  plus an allow-list entry for that repo. There is no separate
  "connected repo" server state — a repo is connected exactly when it
  is in the allow-list. The **Connect repo & open draft PR** button
  does both in one click: it adds the repo to the allow-list when
  missing, then starts a repo-work run on it (clone → change → build
  / tests → push to a new `repo-work/…` branch → **draft** pull
  request, never to main/master). The button shows the repo, the
  derived branch, and the PR title before anything runs, and the run
  is dispatched with structured repo + task/issue params — not by
  parsing a chat message. The usual gates still apply: owner-only,
  allow-list re-checked at push time, `create_repository` always
  refused.
- **Supabase — read-only by default.** The server spawns with
  `--read-only` unless writes are explicitly enabled: per-user
  `writeEnabled` on the `mcp/supabase` doc (Keys → MCP Servers) or
  server env `SUPABASE_MCP_ALLOW_WRITES=1`. In read-only mode the
  upstream server hides most of its write tools from `tools/list`
  and refuses write calls itself — but `execute_sql` and
  `run_notebook` remain listed (the live read-only listing includes
  both), so the site's call-time gate is what actually blocks them:
  the site refuses Supabase write calls (`execute_sql`,
  `apply_migration`, …) at call time before they reach the server.
- **Stripe — read-only by default, and real money.** The upstream
  proxy (`@stripe/mcp`) has no read-only flag and always lists all
  16 tools, so the site's call-time gate is the only backstop:
  write tools (`stripe_api_write` — the whole generic write surface:
  charges, refunds, subscriptions, customers — plus `send_money`,
  `transfer_money`, …) run only when writes are explicitly enabled:
  per-user `writeEnabled` on the `mcp/stripe` doc (Keys → MCP
  Servers) or server env `STRIPE_MCP_ALLOW_WRITES=1`. Reads always
  work when enabled. Use a restricted key (`rk_…`) with only the
  permissions the agent needs — a read-only-permissioned key is the
  recommended second backstop. (There is no separate per-tool
  `send_money` flag: it is gated by the same `writeEnabled` opt-in
  as every other Stripe write tool.)
- **Railway — destructive calls need your explicit ask in that
  turn, and other writes need an opt-in.** The upstream server
  carries no `confirm` parameter on any destructive tool, so the
  site's call-time gate is the only backstop: delete/remove/redeploy/
  scale and other destructive tools run only when the turn's raw
  user message explicitly asked for that exact action (a "do not
  delete" or "should I delete?" never counts). `deploy`
  additionally requires its `path` argument to resolve inside the
  turn's own project directory — the model cannot deploy `/etc`,
  the repo root, or another session's files. The 15
  non-destructive write tools (create project/service/volume/
  domain, …) run only when writes are explicitly enabled: per-user
  `writeEnabled` on the `mcp/railway` doc (Keys → MCP Servers) or
  server env `RAILWAY_MCP_ALLOW_WRITES=1`; otherwise Railway is
  read-only. Destructive tools are not covered by that flag — they
  need the explicit ask regardless.

## Owner scoping + failure isolation

Only the owner (the two admin Google accounts) can see or change the
owner-only servers (GitHub, Supabase, Stripe, Sentry, Search Console,
Railway) or write any MCP setting: the server resolves the acting user from the verified Google identity for
the request's pairing cookie — never from anything the client sends —
and a signed-out caller gets 401, a signed-in non-owner gets 403 on
writes and sees only the read-only servers' enabled state on reads.
A turn with no pairing cookie gets **no MCP tools at all** — the
legacy (null-pairing) identity slot is never consulted for MCP, so a
signed-out visitor cannot inherit the last signed-in identity and
its tokens.

No credential value is ever returned by `GET /api/mcp/config` (only
`credentialsSet: true/false`) or rendered in the UI, credentials are
stored AES-256-GCM encrypted with the key-pool encryption key, and a
server that fails to start or has no credentials is skipped so the
rest of the agent keeps working. That isolation is the design goal
and is covered by tests (a dead server lists zero tools, stays down
with a reason, and the turn continues with the servers that work) —
it is not a guarantee that no MCP failure can ever affect a turn:
a server that hangs until its 30 s timeout still costs the turn
that time, and a config-read failure fails closed for owner-only
servers (disabled) while read-only servers fall back to their env
default (see `isMcpServerEnabledForUser` in `server/mcp/config.ts`
for the deliberate split and the tradeoff).

Other limits, all in `server/mcp/`:

- **Per-caller budget:** at most 100 MCP tool calls per
  (pairing, server) per 10 minutes; over budget is an honest error.
  Tool-call arguments over 64 KB of JSON are refused.
- **Audit log:** every MCP tool call logs one line
  (`[mcp-audit] pairing=<first 8 chars> server=<id> tool=<name>
  ok=<bool>`) — never args or values, and only the first 8 chars
  of the pairing id, because a full pairing id is
  bearer-equivalent.
- **Idle eviction:** a (user, server) child process with no use for
  10 minutes is closed on the next MCP entry point (lazy sweep, no
  keep-alive timer).
- **Shared crypto root (M4):** MCP credentials use the same
  key-pool encryption key as the agent key pools — one leaked env
  value decrypts pool keys + MCP creds + GitHub tokens. That is
  the current design (documented, not fixed): the key lives only
  in server env, never in code, logs, or the repo.

## GitHub server: archived dependency (H4)

`@modelcontextprotocol/server-github@2025.4.8` is **archived and
unmaintained** — the lockfile records it verbatim
(`"deprecated": "Archived and unmaintained; no security guarantees.
See https://github.com/modelcontextprotocol/servers-archived"`) and
it bundles a nested `@modelcontextprotocol/sdk@1.0.1` alongside the
top-level `1.32.2`. The GitHub-maintained replacement is
`github/github-mcp-server`, available as the hosted remote
(`https://api.githubcopilot.com/mcp/`, Streamable HTTP, PAT auth)
or the Docker image `ghcr.io/github/github-mcp-server`.

**Decision: keep the archived package for now, deliberately.**
Neither replacement fits this site today: the Docker image cannot
run on Render (no Docker runtime in the web service), and the
hosted remote needs Streamable-HTTP + PAT/OAuth plumbing the
site does not have (the client's one http transport is keyless +
read-only by construction — it cannot carry a PAT/OAuth credential,
by design — and the remote's OAuth flow works only for hosts with
a registered GitHub App). Replacing it is a separate, larger change (new transport,
new auth flow, new token storage) — not a drop-in version bump.
The risk is contained by the controls already in place: the
version is pinned, the server is owner-only behind the pairing
gate, every write is allow-listed (default-deny), the token is the
owner's own OAuth token with `repo` scope, the spawn is fixed
`node <entry>` from node_modules (never npx), child stderr is
discarded, and a dead server is isolated from the turn. Revisit
when a stdio binary of the official server is shippable or the
hosted remote is wired — until then, do not "upgrade" to the
official server without that work.

Tech debt: the "no shippable stdio binary" premise above is weaker
than it reads — a Go stdio binary of the official server exists
today (`go build` in upstream `cmd/github-mcp-server`; release
binaries exist), so the revisit trigger is satisfiable in principle.
The remaining work is vendoring/shipping that binary, not a
transport change — but it is still a separate change, not a bump.
**Re-check by 2027-01-14** (C25-M3): schedule the stdio-binary
vendoring, or re-date this decision with the blocker. Any advisory
touching the nested sdk 1.0.1 / zod 3 tree is an immediate trigger.

## Figma: not added

Figma Dev Mode MCP was ordered with the other four servers, but it
cannot run on this site and was **not added**:

- The official server is HTTP-only — the remote
  `https://mcp.figma.com/mcp` and the desktop server at
  `http://127.0.0.1:3845/mcp` inside the Figma Desktop app. The
  site's http transport admits only keyless read-only public https
  endpoints (the gemini-docs exception above), so neither Figma
  endpoint — token-authenticated / loopback desktop — qualifies.
- Figma publishes no MCP npm package, and the desktop server needs
  a paid Dev/Full seat.

The known alternative is the community Framelink server
(`figma-developer-mcp@0.13.2`, stdio via `--stdio`, auth
`FIGMA_API_KEY`, free Starter plan works via the REST API, 2
read-only tools) — it would have to be named "Figma (Framelink)",
not "Figma Dev Mode", and it was not implemented in this round.
Revisit if the user wants it.

## Stripe server: deprecated upstream package

`@stripe/mcp@0.3.4` is **deprecated — "No longer maintained; no
further updates, including security fixes"** (the npm deprecation
notice). It is the final version. The hosted replacement
(`https://mcp.stripe.com`, Streamable HTTP) needs credentialed-http
plumbing the client deliberately does not have (its http transport
is keyless read-only only), so the pinned package
stays for now, contained by the same controls as the rest: owner-only
behind the pairing gate, read-only by default, restricted key
(`rk_…`) recommended, no `--api-key` argv (the key travels in env
only), and full secret keys refused from 2027-01-11.

## Node version (C25-H1, fixed 2026-12-14)

Node is pinned **24.22.1** in `render.yaml` (both services), CI and
`.nvmrc`; root `engines` is `^24.22.1 || >=26.12.1`. That is the
whole-tree intersection: transitive `@firebase/*` need `>=24.12`,
sequential-thinking `>=24`, search-console
`^22.23.4||^24.22.1||>=26.12.1`, Sentry `>=22.15`. With
`engine-strict=true`, `npm ci` on Node 22 hard-fails EBADENGINE —
`scripts/check-node-engines.mjs` guards the pin in CI.
Sequential Thinking is therefore **default on** in production (the
runtime-major gate in `mcpEnvDefaultEnabled` still protects older
local runtimes; `MCP_SEQUENTIAL_THINKING_ENABLED` overrides).
Dashboard caveat: a hand-set `NODE_VERSION` env on either Render
service overrides `render.yaml` — it must read `24.22.1`.

## Provenance / maintenance status (A25-02/14/15, checked 2026-12-14)

Each server below is spawned from installed `node_modules` (never
`npx`) with per-user credentials in env. Review this table whenever
a server is added or bumped.

| Server | Package | Publisher | Status | Token scope |
|---|---|---|---|---|
| github | `@modelcontextprotocol/server-github@2025.4.8` | MCP project | **Archived/unmaintained** (lockfile deprecated note) — migration to the maintained official GitHub MCP server is deferred work, not done | user's GitHub token |
| supabase | `@supabase/mcp-server-supabase` | Supabase | maintained | user's PAT, read-only default |
| sentry | `@sentry/mcp-server@4.6.0` | Sentry | maintained; **FSL-1.1-ALv2** (source-available, competing-use restriction — owner acceptance for hosted multi-user use still to record) | user's Sentry token |
| stripe | `@stripe/mcp@0.3.4` | Stripe | **No longer maintained** — hosted Stripe MCP is the successor; migration deferred | user's Stripe key |
| railway | `@railway/cli@5.77.2` | Railway | maintained; postinstall fetches platform binary | user's Railway token |
| context7 | `@upstash/context7-mcp` | Upstash | maintained | optional API key |
| search-console | `@getmcpads/google-search-console-mcp-server@2.1.2` | small-scope publisher | verify before trusting with broad scopes | user's GSC OAuth |
| sequential-thinking | `@modelcontextprotocol/server-sequential-thinking` | MCP project | maintained; `SEE LICENSE IN LICENSE`; needs Node >=24 (pin satisfies it) | none |
