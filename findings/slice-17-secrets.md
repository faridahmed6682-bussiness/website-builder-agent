> **HISTORICAL (2026-12-02 audit)** — most findings here are long fixed; do not read as current truth. Current audit state lives in the pass reports.

# Slice 17 — Secrets + logging (READ-ONLY audit)

## Summary
- Files read: server.ts (full, ~4,490 lines), server/auth.ts, server/agent/githubAuth.ts, server/agent/modelChain.ts, server/router/keys.ts, server/router/index.ts, server/agent/apiOrchestrator.ts (lines 1–~1600, secrets/key-pool/test-key paths), server/agent/memory.ts, server/agent/firebaseConnect.ts, server/agent/keyState.ts (lines 1–~180), server/agent/versions.ts, server/agent/browserWorker.ts (lines 1–~250), server/agent/geminiService.ts (lines 1–~300 only), src/lib/secretsManager.ts, src/lib/serverAuth.ts, src/lib/gemini.ts (partial), .gitignore.
- Findings: 0 Critical, 3 High, 5 Medium, 6 Low. No secret VALUE is reproduced anywhere in this file — locations and shapes only.
- Regressions: none proven to be a regression. The recent merges (043f127, 5061437, 723aa3d, 6d305fb) could NOT be attributed — git commands were forbidden in this checkout, so no finding below is tied to a specific merge; none is a re-report of a 4x-final-audit finding (the deny-lists, masking, 0600 writes and backup exclusions checked here are the fixed versions, except where a gap below shows the fix is incomplete).

## High

### H1 — `.secrets.json.corrupt-<timestamp>` (and `.secrets.json.tmp-<pid>`) bypass the file-read deny-list: any pairing can read full plaintext API keys
- Location: `server.ts` `isForbiddenToolFile()` (exact-match set `PROJECT_SECRET_FILE_NAMES`, early in server.ts) vs `server/agent/apiOrchestrator.ts` `loadSecrets()` corrupt-file handling (~line 870) and `writeSecretsAtomic()` (~line 1010).
- What breaks: `isForbiddenToolFile()` only denies the exact basename `.secrets.json` (plus `.pem`/`.key` suffixes and a few other exact names). When `.secrets.json` is corrupt JSON, `loadSecrets()` renames it to `.secrets.json.corrupt-<timestamp>` at the repo root — a basename that matches NOTHING in the deny-list. `isToolPathReadableByOwner()` then returns true for it (it is not under `data/` or `projects/`), so `POST /api/tools/file-read` serves the whole file — every synced plaintext API key — to ANY paired caller, not just the owner. The same bypass applies to `POST /api/tools/grep` (grep output would return raw key values from the corrupt file) and `GET /api/files/list` (the file is listed by name). The transient `.secrets.json.tmp-<pid>` written by `writeSecretsAtomic()` has the same shape during the write window. The corrupt file is also NOT covered by `.gitignore` (only the exact `.secrets.json` is), so `POST /api/tools/git-commit` (`git add .`) can stage and commit it.
- User-visible impact: a second paired browser — or any caller holding only the server token — can exfiltrate the owner's entire API-key pool with one file-read call, the moment a corrupt-secrets event has ever happened (the corrupt file is preserved indefinitely for inspection, by design).
- Fix: make the deny-list prefix/suffix based, not exact-match: deny any basename starting with `.secrets.json` or `router-keys.json`, any basename ending `.corrupt-*` / `.tmp-*` under a secret basename, and any `.env.*` variant (see L6). Add `.secrets.json.corrupt-*` and `.secrets.json.tmp-*` to `.gitignore`. Consider deleting (not preserving) corrupt secret files after logging, or moving the preserved copy under `data/` where the `data/` read ban already applies.

### H2 — `/api/github/sync` embeds the GitHub token in `.git/config`, which any pairing can then read via file-read
- Location: `server.ts` `POST /api/github/sync` — `remoteUrl = https://x-access-token:<token>@github.com/...` (in the sync handler, ~line 2930), written via `git remote add origin <remoteUrl>`; readable via `POST /api/tools/file-read` with `filePath=.git/config`.
- What breaks: the token is persisted indefinitely in plaintext in `.git/config`. `isForbiddenToolFile()` does not deny `.git/config` (basename `config` matches nothing; `isToolPathReadableByOwner()` returns true for non-`data/`/non-`projects/` paths), so any paired caller can read `.git/config` and extract the full GitHub token — defeating the AES-256-GCM encryption in `server/agent/githubAuth.ts`, which exists precisely so the token is never stored in plaintext. The route is also NOT owner-gated (unlike bash/sandbox/install/verify-build); it relies only on the `ALLOW_GITHUB_SYNC=true` env flag and the legacy-only token resolution.
- User-visible impact: conditional on `ALLOW_GITHUB_SYNC=true` and one sync having run — after that, any paired browser holds a GitHub token with `repo` scope for the owner's account until the remote is removed or the token revoked.
- Fix: do not persist a token-bearing remote. Use `git -c credential.helper=` with a one-shot credential, or the Git Data API path the deploy flow already uses, and remove the remote (or rewrite it token-free) immediately after the push. At minimum, deny `.git/config` (and all of `.git/`) in `isForbiddenToolFile()` / `isToolPathReadableByOwner()`, and owner-gate the sync route like the other shell-equivalent routes.

### H3 — `streamBackup()` has NO secret deny-list, so backups contain plaintext key material (Firebase apiKey in every Firebase-wired project)
- Location: `server/agent/memory.ts` `addProjectDirToZip()` / `streamBackup()` (~lines 480–570). Contrast `server.ts` `GET /api/project/download` and `GET /api/projects/:id/download`, which both filter by a secret basename set.
- What breaks: `addProjectDirToZip()` copies EVERY file under `projects/<session>/` with only a size cap — no secret-basename, `.pem`/`.key`, or `firebase.js` filter. `addFirebaseToProject()` (`server/agent/firebaseConnect.ts`) writes the full Firebase web apiKey in plaintext into `projects/<session>/firebase.js` (and `src/lib/firebase.ts` for Vite projects), so EVERY backup of a Firebase-wired project contains that apiKey in plaintext. The same file is also included by the per-project download endpoint, whose comment claims "a project ZIP can never leak API keys" — false for `firebase.js`. The in-code claim in `memory.ts` that "Key material is NEVER in the zip" is therefore false for any secret file that lands inside a project directory (via clone, git, or an agent write).
- User-visible impact: a backup ZIP the user shares, stores, or loses hands over the Firebase apiKey (and any other secret file inside a project). The Firebase key is a client identifier per Google docs, but this codebase itself treats it as sensitive (encrypted at rest in `data/firebase-config.enc.json`, never logged/returned) — the backup breaks that treatment.
- Fix: apply the same secret deny-list as the download endpoints inside `addProjectDirToZip()` (secret basenames, `.pem`/`.key`, dotfiles), and additionally exclude `firebase.js` / `src/lib/firebase.ts` (or strip the apiKey value from them) from backups and per-project downloads. Add a test that backs up a Firebase-wired project and asserts no `AIza` value appears in the ZIP.

## Medium

### M1 — Full server auth token printed in the startup log on every fresh boot
- Location: `server.ts:612` — `console.log('[auth] SERVER TOKEN: ${serverAuthToken}')`, inside the `serverAuthTokenFresh` branch (~lines 610–614).
- What breaks: the full 64-hex-char server token — the single credential guarding all of `/api/*` — is written to the Render log, which is retained. This is the deliberate bootstrap path (the owner must learn the token somehow), and R2 S01 L-2 already narrowed it from every-boot to fresh-boot-only, so this is NOT a regression. The chained exposure matters: `server/agent/githubAuth.ts` `deriveGitHubTokenKey()` derives the GitHub-token encryption key from `SERVER_AUTH_TOKEN` via SHA-256, so anyone who can read the Render log can both call the API and decrypt every stored GitHub token.
- User-visible impact: log-reader compromise (Render dashboard access, log forwarding) equals full API access plus GitHub-token decryption.
- Fix: keep the fresh-boot print only as a last resort and shorten its retention (e.g. print it once, split across two log lines, or print a one-time pairing URL instead of the raw token); document that setting `SERVER_AUTH_TOKEN` in env vars (already the durable fix named in the adjacent log line) stops the print entirely. No code change is strictly required if the owner accepts the trade-off — record the acceptance.

### M2 — `.gitignore` does not cover `google-services.json`, `*.pem`, or `*.key`
- Location: `.gitignore` (whole file, ~28 lines — covers `data/`, `.secrets.json`, `.env*`, `.nexus_sticky_key.json`, `.oauth-config.json`, `.nexus_local.db`, but NOT `google-services.json`, `*.pem`, `*.key`).
- What breaks: `POST /api/tools/git-commit` runs `git add .` and `/api/github/sync` runs `git add -A`, so any `google-services.json` (Firebase apiKey), `.pem`, or `.key` file sitting in the workspace is staged and can be committed / force-pushed to GitHub — including to a public repo. The `/projects` and file-read deny-lists DO block these names at runtime, but the git path bypasses those lists entirely.
- User-visible impact: a secret file that reaches the workspace (downloaded google-services.json, a generated key) can be published to GitHub by an ordinary commit/sync.
- Fix: add `google-services.json`, `*.pem`, `*.key` (and `.secrets.json.corrupt-*`, see H1) to `.gitignore`; add a pre-commit check in the git-commit route refusing to stage files matching the secret deny-list.

### M3 — Version snapshots can resurrect deleted secrets: snapshot skip-list is incomplete
- Location: `server/agent/versions.ts` `SNAPSHOT_SECRET_BASENAMES` (~lines 40–48) — only `.secrets.json`, `router-keys.json`, `.server-auth-token`, `*.pem`, `github-token-*.enc.json`.
- What breaks: the skip-list misses `.env` / `.env.*`, `google-services.json`, `*.key`, `firebase.js` (plaintext Firebase apiKey, see H3), and `.secrets.json.corrupt-*`. The file header claims the S14-M5 fix means "restoring one could [no longer] resurrect a secret the user had deleted" — true only for the three listed basenames. A secret file inside a project is snapshotted into `data/versions/<session>/<version>/` (up to 20 versions) and copied back wholesale by `restoreVersion()`.
- User-visible impact: deleting a secret from a project does not delete it — restoring any older version brings it back, and the snapshot copies sit on disk indefinitely (pruned only by version count).
- Fix: reuse one shared secret-deny-list (the same set as the download endpoints + `firebase.js`) in `versions.ts`, `memory.ts` (clone/backup), and `server.ts`, instead of three hand-maintained lists that have already drifted apart.

### M4 — `POST /api/tools/detect-secrets` returns the matched secret line (up to 80 chars) to any paired caller
- Location: `server.ts` `POST /api/tools/detect-secrets` (~line 3920) — `detected.push({ file, line, preview: line.trim().slice(0, 80) })`, with NO owner gate (unlike bash/sandbox/install/verify-build).
- What breaks: the regex matches lines shaped `apiKey|secret|token|password|auth|bearer ... '...16+ chars...'` in `src/` and returns the raw line preview. If a hardcoded secret ever lands in `src/`, this endpoint hands the value itself (truncated to 80 chars — enough for most keys) to any paired caller. A detection tool should report file/line/count, never the matched text.
- User-visible impact: low today (no secret is known to be in `src/`), high the day one appears — the scanner becomes the exfiltration path.
- Fix: return only `{ file, line, pattern }` (no `preview`), or redact the matched value; owner-gate the route.

### M5 — `testApiKey()` raw provider error is returned verbatim via `/api/secrets/test-key`
- Location: `server/agent/apiOrchestrator.ts` `testApiKey()` (~lines 1450–1560) returns `{ success: false, message: rawMsg }` for both Gemini and OpenAI-compatible providers; `server.ts` `POST /api/secrets/test-key` returns that result unchanged (`res.json(result)`).
- What breaks: the Phase 4A comment in `server.ts` states provider error text is NEVER forwarded because it "can contain key material, account ids or internal detail" — the verify-on-save path honours that (generic `UNVERIFIED_KEY_MESSAGE`), but the test-key path does not. The route IS owner-only (R2 S01 M-3), which bounds the impact to the owner, but the invariant is still violated in code: any future relaxation of the owner gate, or any provider error that echoes the submitted key, leaks key material to the caller.
- User-visible impact: owner-only today; a provider error containing key/account material would be shown in the UI and stored in chat/system logs.
- Fix: sanitise `testApiKey()` failure messages at the source (map to the same plain-words message as verify-on-save, or strip anything resembling a key before returning), so no route can forward raw provider text.

## Low

### L1 — `GET /api/secrets` masked key exposes first + last 4 characters of every key
- Location: `server.ts` `GET /api/secrets` — `apiKeyMasked: ${k.apiKey.slice(0, 4)}...${k.apiKey.slice(-4)}`.
- What breaks: 8 characters of each key are returned to the owning pairing (correctly owner-filtered, S18-H7). This is standard masking and the values are not reconstructible from it, but it is more than the zero characters the pool-status endpoint returns.
- Fix: optionally mask to last 4 only, or drop `apiKeyMasked` entirely (no client reads it per the route comment).

### L2 — Firebase encrypted config file written without 0600 mode
- Location: `server/agent/firebaseConnect.ts` `storeFirebaseConfig()` — `fs.writeFile(CONFIG_FILE, JSON.stringify({ encrypted: ... }))` with no `mode` option (contrast `githubAuth.ts` token file, `router-keys.json`, `.secrets.json`, server token file — all 0600).
- What breaks: `data/firebase-config.enc.json` is created with the default 0644 mode. The blob is AES-256-GCM encrypted, so this is defence-in-depth only — but any local user / process that can read the file gets the ciphertext, and the key file (`data/firebase-enc-key`, correctly 0600) is the only thing protecting it.
- Fix: pass `{ mode: 0o600 }` and `chmod` on write, matching the other secret files.

### L3 — `/api/system-logs` GET + DELETE have no owner gate; log contents not fully traced
- Location: `server.ts` `GET /api/system-logs` / `DELETE /api/system-logs` (no `isOwnerRequest` check); log entries built by `addSystemLog()` in `server/agent/apiOrchestrator.ts` (`SystemLogEntry`: keyName, provider, model, message, details).
- What breaks: any paired caller can read (and wipe) the diagnostic logs. I could NOT verify every `addSystemLog()` call site in this read-only pass (the orchestrator is ~6,400 lines; only the secrets/key-pool sections were read), so whether any entry's `message`/`details` ever carries provider error text or key material is unproven — marked as could-not-verify rather than as a leak.
- Fix: owner-gate both routes; audit `addSystemLog` call sites and forbid raw provider error text in `details`.

### L4 — Full API keys and the server token live in browser localStorage in plaintext
- Location: `src/lib/secretsManager.ts` (`nexus_api_keys_pool` — full `KeyConfig[]` incl. `apiKey`, re-sent in full to `POST /api/secrets` on every app load by `restoreServerKeysFromLocal()`) and `src/lib/serverAuth.ts` (`nexus_server_token`).
- What breaks: pre-existing design (keys are user-entered, synced server-side, and the local copy is the recovery path after Render wipes `data/`), not a regression — but any XSS in the app, or a shared/unlocked device, reads every key and the server token from localStorage. The chat path also re-sends the user's keys to the server with the request body (`userKeys`/`keys` in `parseOrchestratedChatRequest`), which is by design but widens the copies in flight.
- Fix: no quick fix without redesigning key sync; at minimum document the trade-off, and consider moving the server token to the HttpOnly cookie only (it already exists) instead of localStorage.

### L5 — Router `/v1` error path forwards provider error text (up to 500 chars) to the router-key holder
- Location: `server/router/index.ts` `routeChatCompletion()` — `lastErr = new Error('Model ${model} failed (HTTP ${status}): ${errText.slice(0, 200)}')`, surfaced by `mountRouter()` as `msg.slice(0, 500)`; same shape in `server/agent/browserWorker.ts` `workerFetch()` (`text.slice(0, 200)` into errors returned by live-browser routes).
- What breaks: provider/worker error bodies are forwarded to the caller. The `/v1` caller holds the router key (internal/trusted), and the live-browser caller is the owning pairing, so impact is low — but the same "raw provider text can contain key material" caution from M5 applies, and no sanitisation happens here.
- Fix: replace provider error bodies in outward errors with the status code + a generic message (keep the body in the server log only).

### L6 — Deny-list is exact-match, so `.env.<name>` variants are not denied
- Location: `server.ts` `PROJECT_SECRET_FILE_NAMES` (exact set: `.env`, `.env.local`, `.env.production`) used by `isForbiddenToolFile()` / `isForbiddenProjectFile()` and the download endpoints.
- What breaks: `.env.staging`, `.env.development`, `.env.bak` (and similar suffixed variants) match nothing in the set, so they are readable via file-read/grep, servable from `/projects`, and includable in downloads/backups. `.gitignore` covers `.env*` for git, but not the runtime read paths.
- Fix: deny any basename starting with `.env` (and any basename starting with a secret basename, see H1) instead of exact matches.

## Verified clean (checked, no finding)
- `GET /api/secrets` and `GET /api/secrets/pool-status` return masked values / counts only; full values never leave the server (the pre-2026-11-27 `...k` spread is gone). `GET /api/router/keys` / `routerKeyStatus()` return id/provider/source/status only.
- File-read/write/edit/delete/move, glob, grep, list-dir, files/list, git-status/git-diff, analyze-project, debug-analyze: secret files (`.secrets.json`, `data/router-keys.json`, `data/.server-auth-token`, `github-token*`, `firebase-enc-key`, all of `data/` except own chats/memory) are denied or owner-scoped — EXCEPT the H1 corrupt/tmp variants and the H2 `.git/config` case.
- `/projects` static + fallback: auth-gated, ownership-checked per session segment, dotfiles/secret basenames/`*.pem`/`*.key` denied at both layers, path-confined under `projects/`.
- Whole-repo and per-project downloads: secret basenames + `.pem`/`.key` denied at any depth, top-level `data/` excluded, whole-repo download owner-only, per-project download owner-scoped — EXCEPT `firebase.js` (H3).
- Backup (`streamBackup`): caller's own chats/projects only, `data/` stores excluded — EXCEPT project-embedded secrets (H3).
- `server/agent/githubAuth.ts`: AES-256-GCM, key derived from `SERVER_AUTH_TOKEN` (SHA-256, domain-separated) > env key > 0600 file key; token never logged/returned/embedded in a URL; per-pairing slots; env-token fallback legacy-only.
- `server/agent/firebaseConnect.ts`: AES-256-GCM encrypted config, key from env or 0600 file; status endpoints return projectId/authDomain only.
- `server/router/keys.ts` + `server/agent/keyState.ts`: key values never stored/logged/returned by the state store; identity is SHA-256 fingerprint, only the 12-char prefix may appear in output; `router-keys.json` written 0600.
- `.secrets.json` written atomically, 0600, env-seeded keys never persisted; `saveSecrets` merge preserves other pairings' keys (S18-H7).
- Live-browser cookie values (`GET /api/browser/live/:sessionId/cookies`, Google/site cookie import): owner-checked per session/store; status endpoints return counts/domains only.
- Client bundle: no secret is embedded in the built frontend — keys/token live in localStorage (L4) and are sent only to same-origin `/api/*` (`src/lib/serverAuth.ts` fetch wrapper); `SERVER_AUTH_TOKEN` is never in client code.
- `.gitignore` covers `data/`, `.secrets.json`, `.env*`, `.nexus_sticky_key.json`, `.oauth-config.json`, `.nexus_local.db` — EXCEPT M2/H1 gaps.

## Could not verify (read-only limits of this pass)
- Exhaustive `console.log/warn/error` scan of `server/agent/geminiService.ts` (~5,280 lines; only lines 1–~300 read) and of `server/agent/apiOrchestrator.ts` beyond line ~1600, `browserWorker.ts` beyond line ~250, `keyState.ts` beyond line ~180, and the voice/live-screencast/handoff/memory-routes modules: no secret printed in the portions read (only counts, ids, fingerprint prefixes, and plain-words error labels), but a full-file log scan was not possible without running code/search tooling, which this slice forbids.
- Whether any `addSystemLog()` call site puts provider error text into log `details` (L3).
- Whether the agent's `write_to_file` tool in `geminiService.ts` enforces the same secret deny-list as the HTTP file-write route (the HTTP route does; the agent-tool guard was not reached in the portion read) — this decides whether `.env`/`google-services.json` can ever land inside a project directory in the first place (M3/H3 precondition).
- Attribution of any finding to merges 043f127, 5061437, 723aa3d, 6d305fb (no git access in this checkout, per slice constraints).
