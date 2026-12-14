> **HISTORICAL (2026-12-02 audit)** — most findings here are long fixed; do not read as current truth. Current audit state lives in the pass reports.

# Slice 09 — Browser parity, site-side (read-only audit)

Summary: 5 files read (browserWorker.ts, liveScreencastProxy.ts, liveTranslate.ts, LiveBrowserPanel.tsx, server.ts live-route block + liveKeepAlive.ts + heads of test-s18-isolation.ts / test-r3-browser.ts).
Findings: 0 Critical, 1 High, 6 Medium, 6 Low. No /api/browser/live/* route is missing its S18-H8 owner check.
Note on line numbers: this checkout was read-only without grep/exec, so `file:line` values below are approximate (±a few lines), located from read offsets. Do not treat them as byte-exact.

## Route inventory — owner check (server.ts, live block ~lines 1000–2000)

Every session-scoped route calls `canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))` before touching the worker, and answers 403 otherwise. Verified present on: `POST start` (ownership via `startLiveSession` cap/claim instead — no session exists yet to check), `POST action`, `POST input`, `POST close`, `GET frame`, `GET history`, `POST keepalive` (foreign ids filtered out, `keptAlive` counts only the caller's own), `POST find`, `POST find-clear`, `GET text`, `POST upload`, `GET downloads`, `GET downloads/:downloadId`, `GET :sessionId/cookies`, `POST :sessionId/cookies`, `GET popups`, `POST popups` (opener check + `adoptLiveSession` re-checks), `GET permissions`, `POST permissions`, `GET reader`, `POST translate`, `GET pdf`, `POST viewport`, `POST adblock`, `GET stream` (SSE). WS `stream-ws` checks `canAccessLiveSession` in `liveScreencastProxy.ts` after `checkVoiceLiveAuth` + revoked-pairing check, with `ensureLiveSessionOwnersReady()` first. The `app.use('/api/browser/live', …ensureLiveSessionOwnersReady…)` middleware hydrates the owner map before every live route.

The only live routes NOT using `canAccessLiveSession` are the global cookie-store routes (`GET/POST/DELETE google-cookies`, `GET/POST/DELETE site-cookies`). That is by design, not a gap: those stores are single global worker buckets with no per-session id, gated instead by `forbidNonLegacyCookieStore` / `canAccessCookieStore` (first-importer claim, per-store, durable in Firestore). The documented limitation stands: a non-owner pairing that claims an empty store first can poison the owner's future sessions (worker has no per-pairing store) — already documented in `browserWorker.ts` (`LIMITATION`), not re-reported as new.

Per-route test coverage: `test-s18-isolation.ts` asserts `canAccessLiveSession` negative controls at function level, and `test-r3-browser.ts` (header) claims a static check that the 13 pause-gated routes answer the typed 409. I read only the heads of those test files, not every assertion body — see "Could not verify".

## Verified good (no finding)

- Worker key never reaches the client: `workerFetch`/`workerFetchBinary` set `x-api-key` server-side only; `buildWorkerStreamUrl` (key as `?key=`) is server-side only; panel talks only to `/api/browser/live/*`; `GET /api/secrets` returns masked keys. No key material in any live-route response read.
- Upload cap enforced server-side twice: route returns 413 when `base64.length*3/4 > MAX_LIVE_UPLOAD_BYTES` (500 KB, `server.ts` upload route, after the owner check) and `uploadLiveFile` re-checks (`browserWorker.ts`, `MAX_LIVE_UPLOAD_BYTES`). Panel mirrors it client-side.
- Session-gone handling, no reconnect loop: `isWorkerSessionGoneError` is structural-first (code `session_gone` / exact `error` text, prose regex only for non-JSON 404s); SSE ends the stream at once on session-gone; panel closes both transports, shows Restore (not wake-retry), wake budget is 3 attempts (5s/15s/30s) then a hard error, and the budget is per-tab not per-effect-run. `handleRestoreTab` closes the known-dead session before retrying at a full cap.
- Pause contract on the routes: 13 routes answer typed 409 + `{paused:true}` via `pausedResponse` (`server.ts`); read-only routes (frame/history/downloads/popups/permissions-list/stream/keepalive) correctly do not pause-gate; `POST permissions` (decide) is deliberately not pause-gated — deciding is the user's own action. Panel branches on the typed flag, never regex-tests worker text; `handleTakeOver`/`handleGiveBack` do not claim state on failed pause/resume.
- Cookie proxy scoping: per-session `GET/POST :sessionId/cookies` is owner-checked; inject validates per-entry shape + 8 KB per-value cap (`validateLiveSessionCookies`, max 1000 entries); cookie values are never logged in `browserWorker.ts`.
- Keep-alive bounded: per-session touch every 5 min, stops after 3 failures, registry capped at 10 entries (`liveKeepAlive.ts`), entries expire after 10 min without a client report; WS proxy refcounts one keep-alive per session across sockets.

## Critical

None found.

## High

### H1 — Download and PDF bytes are buffered unbounded in server RAM
- `server/agent/browserWorker.ts` (~`getLiveDownload`, `livePagePdf`): `getLiveDownload` fetches the whole file via `workerFetchBinary` into a `Buffer`, then the route `res.send(file.bytes)`; `livePagePdf` does `Buffer.from(base64, 'base64')` with no size check. Neither enforces any cap (the download list exposes `size`, but the bytes route never consults it before fetching).
- Impact: a page that downloads a very large file (or a worker returning a huge PDF) buffers it whole in the site process on a 512 MB Render instance — OOM / crash, killing every pairing's tabs. The 500 KB upload cap shows the pattern; downloads have no equivalent.
- Fix: enforce a server-side cap before fetching (reject when the listed download `size` exceeds e.g. 50–100 MB), and stream worker bytes to the response instead of buffering the whole `Buffer` (or at minimum check `Content-Length`/byte length incrementally and abort over the cap).

## Medium

### M1 — `POST /api/browser/live/action` has no action allowlist; arbitrary worker verbs + arbitrary fields forwarded
- `server.ts` (~`POST /api/browser/live/action`): after the owner check, `rest = {...body}` minus `sessionId`/`action` is passed straight to `liveAction(sessionId, action, rest)`, and `liveAction` posts `{action, ...payload}` to the worker verbatim. Any paired owner of a session can invoke any worker `/action` verb with any payload — including `evaluate` with an arbitrary JS expression (which find/reader already use by design, so page-JS is not the new risk) and any undocumented/future worker verb outside page scope.
- Impact: a future worker verb with side effects beyond the page (or a verb the site never intended to expose) is reachable with no site-side gate; the site cannot audit which verbs are in use.
- Fix: allowlist the verbs the panel/agent actually use (`goto/back/forward/reload/hover/viewport/pdf/adblock/evaluate/pause/resume` handled separately) and reject others with 400; validate per-verb payload shape (e.g. `evaluate` only from the find/reader/text paths, not raw from this route if possible).

### M2 — Panel navigation controls are not locked while the agent drives; only frame input is
- `src/components/LiveBrowserPanel.tsx` (~`handleGo`, `handleTabAction`, `handleNewTab`, `handleCloseTab`, mini-panel back/forward/reload): `userInputLocked = !takenOver && isAgentRunning` disables frame clicks/keys, type box, find/copy/upload/reader/translate/pdf/adblock/viewport — but the URL-bar Go button, back/forward/reload, new-tab and close-tab buttons have no `userInputLocked` guard.
- Impact: while an agent turn is driving a tab, the user can navigate it (goto/back/reload), open/close tabs, racing the agent's own actions on the same page — the exact race Take-over exists to prevent, reachable without taking over.
- Fix: disable `handleGo` / `handleTabAction` / `handleNewTab` / `handleCloseTab` (both variants) while `userInputLocked`, or route them through the takeover flow; keep Restore exempt (dead session, no agent driving it).

### M3 — Permission and popup banners are hidden in fullscreen view mode, so a blocked page waits invisibly
- `src/components/LiveBrowserPanel.tsx` (~`phase5Banners`, `!isViewMode && …`): popup + permission banners render only outside view mode. In view mode (fullscreen + driving) the user sees no banner at all.
- Impact: a page that asks for location/camera/mic blocks on the permission call with no visible Allow/Deny — the user keeps driving a page that will never proceed, with no cue why; a popup adopted for the tab is never offered and is idle-swept after 10 min.
- Fix: in view mode show a compact floating prompt (one line + Allow/Deny, or a dot/badge on the floating cluster) for pending permissions/popups instead of hiding the banners entirely.

### M4 — `canAccessLiveSession` legacy fallback lets any legacy-presenting caller drive unrecorded sessions (carried residual, not a regression)
- `server/agent/browserWorker.ts` (~`canAccessLiveSession`): a session with no owner record is accessible iff `ownerKey === 'legacy'`. Per `server.ts` R4 S01 F6 (carried, deliberate): a revoked pairing that drops its pairing cookie is indistinguishable from a genuine legacy browser.
- Impact: a revoked second pairing can watch/drive/close a live session whose owner record was lost or predates tracking (and, while it presents as legacy, any legacy-owned session). This is the already-known, deliberately-carried revocation hole, applied to live sessions — listed here for completeness of this slice, not as a new bug.
- Fix (deferred, as already decided for the general case): require a pairing for legacy-owned data access / close the legacy fallback once the Bearer app client presents `x-nexus-pairing`; do not present revocation as a full lockout until then.

### M5 — Translate has a stale-response race and no overall timeout
- `src/components/LiveBrowserPanel.tsx` (~`handleTranslate`): `translateBusy` is set but never checked as a guard, and there is no request id / abort / stale check — changing the language in the reader overlay fires a new translate while the previous one is still running, and the slower earlier response overwrites the newer language's text via `setTranslatedText`.
- `server/agent/liveTranslate.ts` (~`translateText`): up to 3 sequential `chatOnce` calls at 60 s each, no overall timeout — one translate can occupy the route for ~3 min; a failure in any one chunk fails the whole translation even though other chunks succeeded (contrast the empty-chunk skip already present).
- Impact: user picks Bengali, quickly switches to English, ends up reading Bengali (or vice versa); repeated translates can queue up LLM calls on the cheap chain.
- Fix: tag each translate with an incrementing id, ignore responses from superseded ids (and disable the language select while `translateBusy`); add an overall timeout (~90 s) and keep already-translated chunks when a later chunk fails.

### M6 — `startLiveSession` forwards unvalidated width/height to the worker
- `server.ts` (~`POST /api/browser/live/start`): `Number(body.width)` / `Number(body.height)` are passed through; `browserWorker.ts` `startLiveSession` forwards them with no range check — unlike `liveSetViewport`, which enforces 200–2000 px per side.
- Impact: a caller can ask the worker for an absurd viewport (e.g. 100000×100000 or negative), risking worker-side allocation/render failure for a shared-pool context.
- Fix: validate/clamp width/height to the same 200–2000 bounds as `liveSetViewport` (or drop them and use the worker default when out of range).

## Low

### L1 — Worker key travels as a `?key=` query param to the worker WS
- `server/agent/liveScreencastProxy.ts` (~`buildWorkerStreamUrl`): `${wsBase}/api/live/<id>/stream?key=<apiKey>`. The comment says the URL never leaves the server, but a query string is the part of a URL most likely to land in worker/proxy access logs.
- Impact: key material in logs on the worker side (low — worker is the user's own service, and browsers cannot set WS headers, which is why the query param exists).
- Fix: if the worker ever accepts an `Authorization` header or WS subprotocol for the key, prefer it; otherwise record this as accepted risk.

### L2 — No per-pairing concurrency cap on SSE streams / WS screencast sockets
- `server.ts` (~`GET /api/browser/live/stream`): every stream polls `getLiveFrame` every 600 ms with no check for an existing stream on the same session; `liveScreencastProxy.ts`: any number of WS sockets may proxy the same session (keep-alive is refcounted, but each socket opens its own worker WS).
- Impact: a caller opening many streams multiplies frame-fetch load on the shared 4-context worker pool.
- Fix: allow one SSE stream + one WS proxy per (pairing, session); answer extras with 429 / close with a message.

### L3 — `sendInput` and hover swallow failures silently
- `src/components/LiveBrowserPanel.tsx` (~`sendInput`, `handleFramePointerMove` hover): both `.catch(() => {})` / `console.warn` only — a click/key/hover rejected by the worker (e.g. 409 while paused) gives the user no feedback.
- Impact: taps that do nothing, with no cue to take over / retry.
- Fix: show a transient notice after a repeated input failure (debounced, so one hover 409 does not spam).

### L4 — `handleCloseTab` computes the next active tab from a stale `tabs` prop
- `src/components/LiveBrowserPanel.tsx` (~`handleCloseTab`): `remaining` / `nextActive` are computed from the `tabs` prop captured before the awaited `postLive('close')`, while `onTabsChange` correctly uses a functional updater (C-MED-8 pattern used elsewhere in the same file).
- Impact: if the agent opens a tab during the close round-trip, the panel can activate the wrong tab (or none).
- Fix: compute the next active tab from `tabsRef.current` (already maintained) or inside the functional updater.

### L5 — Worker error text is forwarded into client-facing API errors (guess)
- `server/agent/browserWorker.ts` (~`workerFetch`): failures throw `` `Browser worker HTTP <status>: <first 200 chars of body>` ``, and routes return it via `errMsg`. I did not see the worker echo request material in its errors — this is a guess, flagged as such.
- Impact: if the worker ever echoes request data (URL/key) in an error body, it reaches the paired client.
- Fix: map worker failures to fixed client strings and log the worker detail server-side only.

### L6 — New-tab at a full cap waits out the ~90 s worker wake before the 429
- `server/agent/browserWorker.ts` (~`startLiveSession`): `waitForWorkerReady()` runs before `liveSessionCountFor`, so a click on New Tab when the cap is already full can take up to 90 s before answering "tab limit reached".
- Impact: slow, confusing UX on the exact path the user hits at the cap.
- Fix: fast-path the recorded count first — if the in-memory/durable record already shows `>= cap` owned sessions, answer 429 immediately; wake + probe only when a slot may be free.

## Regressions vs the 4x final audit (313 findings, fixed at c082c98)

None found in the code read. The R1–R4 fixes named in the code are present and intact: structural-first session-gone/pause detection (`isWorkerSessionGoneError`, `isWorkerPausedError`), gone-only cap probing (`probeLiveSession` tri-state), typed 409 pause answers, durable live-owner map with boot hydrate + `readoptLiveSessions`, popup-adoption ownership check (`adoptLiveSession` verifies the popup is in the opener's list), per-entry cookie validation, and the WS/SSE dead-session guards (R3 S05-F7). No finding above is a re-report of a fixed audit bug; M4 is a previously carried residual, explicitly labelled as such.

## Could not verify

- Per-route HTTP-level tests: the owner checks were verified in route code, and `test-s18-isolation.ts` / `test-r3-browser.ts` assert at function/static level, but I read only their heads — I did not read every assertion body, and I ran nothing (read-only constraint), so I cannot confirm a live-HTTP test exists for each individual route.
- Agent-tool pause handling: whether the agent's `browser_*` drive tools (in `server/agent/geminiService.ts`, outside this slice's read list) check the paused state / surface the typed 409 before acting — not verified here; the HTTP routes and panel do their part.
- Worker-side enforcement: pool cap, pause verbs, per-session cookie application, download/PDF size behaviour on the worker itself — the worker repo is out of scope; all worker-side claims above are conditional on the worker behaving as its site-side comments describe.
- Recent merges (043f127, 5061437, 723aa3d, 6d305fb): no git access under the read-only constraint, so I cannot attribute any finding to a specific merge or confirm none of them reintroduced an audit bug beyond the code-as-read above.
