> **HISTORICAL (2026-12-02 audit)** — most findings here are long fixed; do not read as current truth. Current audit state lives in the pass reports.

# Slice 01 — Server entry + auth (READ-ONLY audit)

Files read: `server.ts` (full, ~4499 lines), `server/auth.ts` (full), `server/agent/pairingRegistry.ts` (full, to resolve the pair/revoke flow), `server/router/index.ts` + `server/router/keys.ts` (full, to resolve the `/v1` auth mount), `server/agent/voiceLive.ts` + `server/agent/liveScreencastProxy.ts` (full, to resolve WS upgrade auth). `server/agent/auth.ts` does not exist in this checkout.
Findings: 0 Critical, 1 High, 5 Medium, 8 Low — 14 total, of which 2 are explicitly documented in-code as known-carried / known-open (flagged, not new).
Regression check vs merges 043f127, 5061437, 723aa3d, 6d305fb: could not verify — git use was forbidden in this checkout, so no finding below is attributed to a specific merge; the re-pair defect (M-1) carries an `S18-M4 (R1)` comment tag, suggesting R1-era code, but that is a guess, not provenance.

## Critical

None.

## High

### H-1 — `OPTIONS` requests bypass server auth and execute four `app.all()` tool routes unauthenticated

- **Location:** `server/auth.ts:136` (`if (req.method === 'OPTIONS') { next(); return; } // CORS preflight carries no auth`) combined with `server.ts:4077` (`app.all('/api/tools/claw-doctor', …)`), `server.ts:4089` (`app.all('/api/tools/claw-status', …)`), `server.ts:4099` (`app.all('/api/tools/claw-acp', …)`), `server.ts:4159` (`app.all('/api/tools/clawhip', …)`).
- **What breaks:** `requireServerAuth` passes *every* `OPTIONS` request through, and `app.all()` matches `OPTIONS` as a method. The CORS middleware in `server.ts:551-572` only terminates `OPTIONS` when an `Origin` header is present (204 if allowed, 403 if not); a direct request with no `Origin` (curl, any script — exactly the "direct request" attacker the server lock was built to stop, see `server/auth.ts` header comment) sails past auth and executes the handler. Verified from the handler bodies: on `OPTIONS`, `claw-doctor` runs `runClawDoctor` with `runNetworkCheck` taken from the query string (`server.ts:4079-4081`), `claw-status` runs `getClawStatus()` (`server.ts:4091`), `claw-acp` runs `getClawAcpInfo` with the action from the query (`server.ts:4101-4104`), and `clawhip` runs `routeClawHipEvent(action, eventType, message, metadata)` with all four parameters taken from the query string (`server.ts:4161-4166`). No token, cookie, or pairing is needed. User-visible impact: anyone with the public Render URL can run the Claw diagnostics (environment / runtime / memory / API-key status) and fire the ClawHip event router without ever pairing.
- **Blast radius caveat (out of slice):** the exact damage depends on what `runClawDoctor` / `getClawStatus` / `getClawAcpInfo` / `routeClawHipEvent` do inside `server/agent/geminiService.ts`, which this slice did not read. At minimum this is unauthenticated execution of admin diagnostics; `clawhip` may have side effects. The bypass itself is proven by the code above.
- **Fix:** delete the blanket `OPTIONS` early-return in `requireServerAuth` (`server/auth.ts:136`). The CORS middleware already terminates legitimate preflights (allowed `Origin` → 204, disallowed → 403) before auth runs, and browsers always send `Origin` on preflight, so no legitimate preflight is lost; a no-`Origin` `OPTIONS` then correctly gets 401. Defence in depth: change the four `app.all()` routes to the methods they actually serve (`app.get`/`app.post`).

## Medium

### M-1 — Re-pairing a revoked browser keeps its revoked pairing id, so the documented "pair again" recovery never works

- **Location:** `server.ts:667` + `server.ts:670` (`if (isPairingRevoked(resolvePairingId(req))) clearPairingIdCookie(res);` then `const pairingId = setPairingIdCookie(req, res);`), with `server/auth.ts:241-243` (`setPairingIdCookie` keeps `resolvePairingId(req)` when present) and `server/agent/pairingRegistry.ts:286-289` (`registerPairing` doc: "A revoked entry stays revoked — re-pairing a revoked browser must mint a fresh id (server.ts clears the cookie first), never revive the revoked one").
- **What breaks:** `clearPairingIdCookie(res)` only queues an expired cookie in the *response*; `setPairingIdCookie` then reads the *request*, which still carries the revoked id, and re-sets that same id (the response ends up with two `Set-Cookie` headers for `nexus_pair_id`, the re-set revoked id winning in the browser). `registerPairing` correctly refuses to revive the revoked entry, so the browser keeps a revoked id and every subsequent `/api` call 403s ("Pair again to continue") forever. The comments in two files promise the opposite ("clear the cookie first so a fresh id is minted", "a revoked browser can still re-pair and get a fresh id", `server.ts:622-624`). User-visible impact: after the owner revokes a browser, that browser can never recover by re-pairing — its only escape is manually clearing site data/cookies. Fail-closed security-wise (revocation holds), so this is availability, not a bypass. **Not a regression I can prove** (git forbidden); the `S18-M4 (R1)` tag suggests the defective clear-then-keep sequence dates to the R1 wave — treat as a guess.
- **Fix:** mint the fresh id in the handler instead of relying on the response cookie clear, e.g. add a `forceFresh` option to `setPairingIdCookie` (or have the pair handler pass `null` as the existing id when revoked) so a revoked re-pair gets `crypto.randomBytes(16).toString('hex')` and that fresh id is what gets registered and returned.

### M-2 — [KNOWN CARRIED RESIDUAL, not new, not a regression] A revoked pairing that drops its pairing cookie keeps legacy access to the owner's legacy-owned data

- **Location:** `server.ts:628-641` (comment block above the revocation middleware, `server.ts:642-653`): "Residual (R3 S01 C-1, measured R4 S01 F6 — CARRIED, not closed): a revoked browser that drops its pairing cookie is indistinguishable from a genuine legacy browser, so it keeps reading/writing the owner's legacy-owned data (chats/memory/projects/jobs)".
- **What breaks:** revocation is enforced only when the revoked id is presented. A revoked browser that deletes its `nexus_pair_id` cookie (or calls with `Bearer` only) reads as `legacy` and retains full read/write access to every legacy-owned chat, memory file, project, and job. It cannot reach sessions recorded under its revoked id and cannot pass owner-only gates, but the owner-facing "revoked" state is not a full lockout. User-visible impact: revoking a browser does not reliably cut off a knowledgeable user (one who knows the shared server token and how to drop a cookie).
- **Fix (as the code itself notes):** the clean close is "no pairing cookie means no data access", which requires the Bearer-only app to adopt the `x-nexus-pairing` header path first and every legacy browser to re-pair once. Until then, do not present revocation to the owner as a full lockout — the revoke UI should say the browser keeps legacy access unless its cookies are cleared / the token is rotated.

### M-3 — [KNOWN OPEN, deferred in R2, not a regression] `GET /api/router/usage` returns global, unfiltered usage to any pairing

- **Location:** `server.ts:3224` (`app.get('/api/router/usage', … res.json(await routerUsageSummary());`), with the acknowledgement at `server.ts:3186-3191` ("Usage is NOT filtered here: routerUsageSummary aggregates by model with no owner field on the records … scoping it needs a usage-schema change, out of this cluster").
- **What breaks:** every other router-dashboard read is pairing-filtered (`/api/router/keys`, `/api/router/status`), and the per-pairing `/api/agent-usage` exists — but this route hands any paired browser the whole server's usage by model (requests + prompt/completion tokens per model). No key values leak, but a second pairing can see how much the owner is using each model.
- **Fix:** add an owner field to the router usage records (the schema change the comment defers) and filter `routerUsageSummary` by the caller's owner key, mirroring `agentUsageSummary`.

### M-4 — Any paired browser can read and wipe the shared system log (`GET`/`DELETE /api/system-logs` have no owner gate)

- **Location:** `server.ts:2149` (`app.get('/api/system-logs', … res.json({ logs: getSystemLogs() });)`) and `server.ts:2157` (`app.delete('/api/system-logs', … clearSystemLogs(); …)`).
- **What breaks:** unlike the owner-only destructive routes (bash, sandbox, install, verify-build), these two routes check nothing beyond server auth. Any paired browser can read the shared diagnostic log and delete it outright, destroying the owner's error/key-rotation history. Content sensitivity of the log itself is **not verified** (`getSystemLogs` lives in `server/agent/apiOrchestrator.ts`, out of this slice); the missing gate on both routes, including the destructive `DELETE`, is proven.
- **Fix:** gate both routes with `isOwnerRequest(req)` (403 + `OWNER_PAIRING_REQUIRED_CODE`), matching the other shared-state destructive routes.

### M-5 — `POST /api/tools/git-commit` stages and commits the whole repo (`git add .`) with no ownership scoping

- **Location:** `server.ts:3725-3731` (`app.post('/api/tools/git-commit', … await execFilePromise('git', ['add', '.'], …); await execFilePromise('git', ['commit', '-m', message], …)`), with no `isOwnerRequest` / ownership check.
- **What breaks:** the neighbouring read routes were scoped in R3 (`git-status` filters output by owner, `server.ts:3706-3716`; `git-diff` filters by owner, `server.ts:3740-3744`), but the write side was not. Any paired browser can commit *every* pairing's uncommitted work — including the owner's session projects and repo files — into the shared git history under one commit message. User-visible impact: another pairing's in-progress work gets committed (and potentially pushed later by the deploy/sync flow) without their knowledge.
- **Fix:** scope the commit to the caller's own paths (e.g. `git add` only `projects/<own-session>/…` paths, or require `isOwnerRequest` for a repo-wide commit), mirroring the `filterGitStatusForOwner` / `filterGitDiffForOwner` treatment. This is a gap the R3 fix left, not a regression — no evidence it was ever scoped.

## Low

### L-1 — Fresh server token is printed in plaintext in the boot log

- **Location:** `server.ts:612` (`` console.log(`[auth] SERVER TOKEN: ${serverAuthToken}`); ``), reached only when no `SERVER_AUTH_TOKEN` env var exists and no valid token file exists (`server.ts:599-613`).
- **What breaks:** the full 256-bit server token lands in Render logs, which are retained. Anyone with log access (or a log leak) owns the server lock. Mitigated in practice: the live setup uses `SERVER_AUTH_TOKEN` in env vars, in which case this branch never runs (and R2 S01 L-2 already stopped re-printing a stored token). User-visible impact: none while the env token is set; a fresh-boot token exposure if the env var is ever unset.
- **Fix:** keep the env-var path as the only supported bootstrap (fail boot with "set SERVER_AUTH_TOKEN" instead of printing), or print only a short prefix so the owner can recognise the token without the log holding the whole secret.

### L-2 — `GET /api/auth/me` comment promises "No auth gate" but the route is behind `requireServerAuth`

- **Location:** `server.ts:687-692` (comment: "No auth gate: an unpaired caller simply gets pairingId null / isOwner false") vs `server.ts:620` (`app.use('/api', requireServerAuth)`) and `server/auth.ts:127-131` (`AUTH_EXEMPT_PATHS` does not include `/auth/me`).
- **What breaks:** an unpaired browser calling `/api/auth/me` gets 401, not `{ pairingId: null, isOwner: false }`. Fail-closed, so no security hole — but the UI's "am I paired / am I owner" probe cannot work before pairing, and the comment misleads future maintainers into treating the route as public. User-visible impact: minor; the pair flow must handle the 401.
- **Fix:** either exempt `/auth/me` in `AUTH_EXEMPT_PATHS` (it reveals only the caller's own id, already in their cookie) or correct the comment to say the route requires the server token and 401s when unpaired.

### L-3 — `/v1` router key is compared with `===`, not a timing-safe compare

- **Location:** `server/router/index.ts:552` (`if (auth === \`Bearer ${getRouterApiKey()}\`) { next(); return; }`), unlike the server token check in `server/auth.ts` (`checkServerAuthToken`, `crypto.timingSafeEqual`).
- **What breaks:** a remote timing side-channel on the router key comparison. The key itself is sound (env override or boot-generated 48-hex, `server/router/keys.ts`, never printed or returned to clients), so exploitability is negligible — this is hygiene, not an open hole.
- **Fix:** compare with `crypto.timingSafeEqual` on equal-length buffers, mirroring `checkServerAuthToken`.

### L-4 — CORS preflight `Access-Control-Allow-Headers` omits `x-nexus-pairing`

- **Location:** `server.ts:565` (`res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');`).
- **What breaks:** the R4 S01 F8 Bearer-pairing path (`server/auth.ts`, `resolvePairingId` accepts the `x-nexus-pairing` header) cannot be used by a cross-origin client (e.g. dev on `localhost:5173`, an allowed origin at `server.ts:547`): the browser's preflight will not authorise the header and the request is blocked. Same-origin clients (the production SPA) are unaffected. Whether any real client calls cross-origin with that header is **not verified in this slice** (client code out of scope).
- **Fix:** add `X-Nexus-Pairing` to the allowed-headers list.

### L-5 — `500` error responses echo raw `err.message` verbatim (internal detail / absolute paths)

- **Location:** pattern throughout `server.ts`, e.g. `server.ts:4084` (`res.status(500).json({ error: errMsg(err) })` in `claw-doctor`) and the final error middleware (`server.ts`, after the SPA catch-all: `res.status(status).json({ error: errMsg(err, 'Internal server error') })` for `/api/*`); `errMsg` returns `Error.message` unchanged.
- **What breaks:** filesystem / exec / provider error text (which can contain absolute server paths and command fragments) is returned to any authenticated caller, including non-owner pairings. The codebase itself applies the opposite rule elsewhere (verify-on-save: "Provider error text is NEVER forwarded"). User-visible impact: low-grade information disclosure aiding further probing; no secret values were seen leaking this way in the routes read.
- **Fix:** return a generic message plus a server-side log id for 500s on non-owner routes, and keep raw messages only for owner-only routes or 4xx validation errors.

### L-6 — WS upgrade accepts the server token as a `?token=` query parameter (token in the URL)

- **Location:** `server/agent/voiceLive.ts:436-437` (`const token = new URL(req.url || '', 'http://localhost').searchParams.get('token') || ''; if (token && checkServerAuthToken(token)) return true;`), reused by the screencast proxy via `checkVoiceLiveAuth` (`server/agent/liveScreencastProxy.ts`, `handleUpgrade`).
- **What breaks:** the token rides in the URL, so it can persist in browser history, bookmarks, and any access logging that records request URLs. The code comments note `req.url` is never logged on this path, but the cookie path is the safe primary and the query fallback is unavoidable for WS (browsers cannot set an `Authorization` header on a handshake). The token check itself is timing-safe.
- **Fix:** prefer the paired `nexus_auth` cookie (already first); document the `?token=` form as one-time only and have clients strip it from the URL after connecting; no code change strictly required.

### L-7 — Auth and pairing cookies have no `Secure` flag (deliberate, localhost trade-off)

- **Location:** `server/auth.ts:153-159` (`setServerAuthCookie`: `httpOnly: true, sameSite: 'strict', path: '/', maxAge: 1y` — no `secure`) and `server/auth.ts:244-249` (pairing cookie: `httpOnly: true, sameSite: 'lax'`, no `secure`). The comment at `server/auth.ts:148-152` justifies it (plain-http localhost/Termux dev).
- **What breaks:** if the site is ever served over plain HTTP on a network (not just localhost), both bearer cookies could be sniffed. On Render (HTTPS) they are still carried over TLS. `HttpOnly`, `SameSite`, and 1-year expiry are all correct.
- **Fix (optional):** set `secure: true` when the request is over HTTPS (requires `app.set('trust proxy', 1)` behind Render's proxy so `req.secure` is trustworthy); keep the non-secure form for localhost dev only.

### L-8 — `POST /api/github/verify-token` is a validity oracle for arbitrary GitHub tokens

- **Location:** `server.ts:2712` (`app.post('/api/github/verify-token', …)` — takes any `token` from the body, calls `users.getAuthenticated`, returns `{ valid: true, user, name, avatar }`).
- **What breaks:** any paired browser can test a candidate GitHub token and learn whether it is valid and whose account it belongs to. The token is not stored by the route, and the caller must already possess the candidate token, so this is a low-severity oracle, not a leak of the owner's token.
- **Fix:** owner-gate it like `/api/secrets/test-key` and `/api/secrets/models` (both already `isOwnerRequest`-gated for the same oracle reason), or drop the route in favour of the save-flow verification.

## Checked and clean (no finding)

- `AUTH_EXEMPT_PATHS` (`server/auth.ts:127-131`) is minimal and justified: `/health` (no data), `/auth/pair` (checks the token itself), `/github/oauth/callback` (one-time `state`-bound, token exchange server-side). `/github/oauth/start` is deliberately *not* exempt.
- Every `/api/*` route in `server.ts` is defined after `app.use('/api', requireServerAuth)` (`server.ts:620`); `/generated` (`server.ts`, after `/api/ready`) and `/projects` are explicitly gated too, and unknown `/api/*` paths get a JSON 404 before the SPA catch-all.
- `/v1/*` is outside the `/api` mount but has its own key gate (`requireRouterKey`, `server/router/index.ts:550-554`); the router key is boot-generated or env-set and never printed or returned.
- WS upgrades (`/api/voice/live`, `/api/browser/live/stream-ws`) bypass Express auth by design but check auth themselves (`checkVoiceLiveAuth`, `voiceLive.ts:419-442`), plus revocation and per-session ownership before upgrade.
- Token comparison is timing-safe (`checkServerAuthToken`, `server/auth.ts`); the 401 message leaks nothing; `GET /api/secrets` returns masked values only; owner gates use the server-side pairing registry (`isOwnerRequest`), never cookie absence.
- No token value was found printed or returned anywhere else in the files read (the single exception is L-1).
