> **HISTORICAL (2026-12-02 audit)** — most findings here are long fixed; do not read as current truth. Current audit state lives in the pass reports.

# Slice 19 — Deploy + config audit (read-only)

## Summary
- Files read: `render.yaml`, `package.json`, `vite.config.ts`, `tsconfig.json`, `server.ts` (lines 1–900 and 4200–4498), `vercel.json`, `projects/render.yaml`, `projects/vercel.json`, `.gitignore`, `eslint.config.mjs`, `README.md` (lines 1–80).
- Findings: 0 Critical, 0 High, 2 Medium, 3 Low. No regressions of the 4x final-audit fixes (313 findings, all fixed at `c082c98`) were found — the JSON body cap is still 2 MB, the 256 MB heap cap is still in place, and the plain-Node start command is still wired end-to-end.
- Method note: read-only file viewing only (`muse.read`). No exec/git/npm/build/test was run. Anything that needs the live Render dashboard, git history, or a running process is marked "could not verify" below.

## Medium

### M1 — README still prescribes the pre-R3 start command `npx tsx server.ts`
- **Location:** `README.md:47` (Render manual-setup steps) vs `render.yaml:12` (`startCommand: node dist-server/server.js`) and `package.json:10` (`"start": "node dist-server/server.js"`).
- **What breaks:** The README's step 2 tells anyone creating the service by hand (not via Blueprint) to set Start to `npx tsx server.ts`. That is the pre-R3-precompile command. Under tsx the server boots at ~338 MB RSS vs ~162 MB on plain Node (per the comment at `render.yaml:7–11`), which puts it back into the exact failure mode R2 MEMORY F1 fixed — five `exceeded its memory limit` restarts on 2026-12-01 against Render free's 512 MB cgroup, with only the 256 MB heap cap (`render.yaml:33–34`) as headroom. If the live service was ever created/edited manually from this README, it may still be running tsx today.
- **Fix:** Change `README.md:47` to `- Start: \`node dist-server/server.js\`` and add one line that the start command must match `render.yaml` (Blueprint is the source of truth; the dashboard value wins on a Blueprint-detached service, as `render.yaml:28–32` already warns).
- **Regression?** No — not a reverted audit fix. The README was correct before R3 precompile and went stale when R3 landed; the code itself is consistent.

### M2 — Root `vercel.json` would silently kill the whole API if the repo is ever deployed to Vercel
- **Location:** `vercel.json:1–10` (whole file).
- **What breaks:** `buildCommand` is `vite build` only (no `build:server`, no server at all) and the single rewrite `/(.*) → /index.html` has no `/api/*` passthrough. A Vercel import would pick this file up automatically and produce a static SPA whose every `/api/*` call returns `index.html` with HTTP 200 — the UI would load but chat, keys, deploy, and every other backend call would fail with confusing HTML-instead-of-JSON errors. The same class of bug is what the D10 JSON-404 guard in `server.ts` (unknown `/api/*` → 404 JSON, registered before the SPA catch-all) was built to prevent on Render. `README.md` documents only Render + Termux + local dev as deploy targets, so this file is dead config that invites a wrong deploy. (Not to be confused with `projects/vercel.json`, which is a template for generated projects and is fine.)
- **Fix:** Delete the root `vercel.json` (Render is the only deploy target) — or, if Vercel must stay an option, add an `/api/*` passthrough and a serverless entrypoint, which the long-lived Express server does not currently have; deletion is the honest fix.
- **Regression?** No — pre-existing dead config, not a reverted audit fix.

## Low

### L1 — Stale "384 MB" heap-cap comment at the boot memory log
- **Location:** `server.ts:4403–4404`: `// D9: log memory at boot so an OOM on Render free (512 MB) can be diagnosed from the log (NODE_OPTIONS caps old-space at 384 MB).`
- **What breaks:** Nothing at runtime — the actual cap is 256 MB (`render.yaml:34`, `value: --max-old-space-size=256`). But the comment is wrong since R2 changed 384 → 256, and it sits directly above the boot memory log (`server.ts:4405–4406`), so the next person diagnosing an OOM from the logs will reason against a 384 MB cap that does not exist.
- **Fix:** Change "384 MB" to "256 MB" in the comment.
- **Regression?** No — leftover from R2's own fix (the value was changed, this comment was not).

### L2 — No `NODE_VERSION` pinned in `render.yaml`; build depends on Render's default Node
- **Location:** `render.yaml:1–15` (no `NODE_VERSION` env var) vs `package.json:63–64` (`"engines": { "node": ">=20.19" }`).
- **What breaks:** The build runs on whatever Node version Render defaults to. If that default ever drops below 20.19, `npm install` warns (or fails if `engine-strict` is ever enabled) and the build can break for a reason invisible in this repo. The build also uses the TypeScript 6 alias + `@typescript/native` (TS 7) side-by-side setup (`package.json:60`, `eslint.config.mjs` header), which is version-sensitive.
- **Fix:** Add `- key: NODE_VERSION` with an explicit value (e.g. `22`) to `render.yaml` `envVars`, matching the Node version the live service is known-good on.
- **Could not verify:** Render's current default Node version was not verifiable from the repo alone (no dashboard/browser access in this audit).

### L3 — `package.json` still names the app `react-example`, version `0.0.0`
- **Location:** `package.json:2` (`"name": "react-example"`), `package.json:4` (`"version": "0.0.0"`).
- **What breaks:** Cosmetic only — the name/version show up in build logs and npm metadata, mislabelling the service. No runtime impact.
- **Fix:** Rename to `"website-builder-agent"` (matching `render.yaml:3`) and set a real version.
- **Regression?** No.

## Checked, no issue found

- **Start command matches the built output end-to-end:** `render.yaml:12` (`node dist-server/server.js`) = `package.json:10` (`"start"`). `package.json:8` (`"build"`) runs `lint` + `vite build` + `build:server`; `package.json:9` (`"build:server"`) is `esbuild server.ts --bundle --platform=node --format=esm --packages=external --outfile=dist-server/server.js`. `esbuild` is in `devDependencies` and `render.yaml:6` installs dev deps (`npm install --include=dev`). `dist-server/` is gitignored (`.gitignore`, R3 precompile note) and rebuilt on every deploy. All scripts referenced by `render.yaml` and by `server.ts` (`npx tsc --noEmit`, `npx vite build` in the verify-build route) exist.
- **JSON body limit NOT reverted:** global `express.json({ limit: '2mb' })` at `server.ts:587`; the one legitimate large-body route gets its own 10 MB parser at `server.ts:579` (`/api/tools/file-write`). The 50 MB limit from the R2 MEMORY F5 fix is gone.
- **Memory caps present:** heap `--max-old-space-size=256` in `render.yaml:33–34`; boot memory logging at `server.ts:4405–4406`; `FETCH_BODY_LIMIT` 1 MB in `server.ts` (`const FETCH_BODY_LIMIT = 1024 * 1024`, near `resolvePort()`); the D11 production check refuses to start without `dist/index.html`.
- **Host/port binding correct for Render:** `httpServer.listen(PORT, '0.0.0.0', …)` at `server.ts:4456`; `resolvePort()` reads `--port`/`-p`/`--port=` flags, then `process.env.PORT`, defaulting to 3000.
- **Health check path exists and is safe:** `healthCheckPath: /api/health` (`render.yaml:13`); `GET /api/health` in `server.ts` returns HTTP 200 with `status: 'ok'` only when `dist/index.html` exists, else `'degraded'` — deliberately never flapping the Render check. `/api/ready` (auth-gated) returns 503 when the catalog is empty or `data/` is unwritable.
- **No secrets in checked-in config:** `render.yaml` declares every secret-bearing key with `sync: false` (`SERVER_AUTH_TOKEN`, `ROUTER_API_KEY`, `FREE_LLM_API_*`, `GEMINI/GROQ/OPENROUTER_API_KEYS`, `GITHUB_*`, `RENDER_*`, `BROWSER_WORKER_*`, `FIREBASE_*`, `GOOGLE_OAUTH_*`, `APP_URL`); only non-secret literals are inlined (`NODE_ENV: production`, `DISABLE_HMR: "true"`, `FREE_LLM_API_MODEL: auto:balanced`, `NODE_OPTIONS`). No key material appears in any file read. `.env*`, `.secrets.json`, `.nexus_sticky_key.json`, `data/`, `.oauth-config.json`, `.nexus_local.db` are all gitignored.
- **Vite/PWA config:** `vite.config.ts` `workbox.navigateFallbackDenylist` excludes `/^\/api\//`, `/^\/projects\//`, `/^\/generated\//`, so the service worker cannot hijack API calls. Dev server binds `0.0.0.0:3000` (dev-only) and honours `DISABLE_HMR`. `@` alias (`vite.config.ts` resolve + `tsconfig.json` paths) agree.
- **Lint/typecheck wiring:** `lint` (`tsc --noEmit`, `package.json:13`) and `lint:eslint` (`eslint .`, `package.json:14`) both exist and are runnable; `eslint.config.mjs` is a flat config with type-aware `typescript-eslint` + `projectService`. `tsconfig.json` excludes `server/agent/skills` from typecheck and `eslint.config.mjs` ignores it too — this is deliberate and documented in both files (vendored upstream skill content, 4 files), not a regression; it does mean those files get zero type/lint coverage from `npm run build`, which is a known accepted gap, not a finding.
- **Single-service shape:** `render.yaml` declares exactly one web service (`website-builder-agent`, free plan, `autoDeploy: true`). No second service is expected — the FreeLLMAPI-compatible router is embedded in the same service (`server/router/`, same port, `/v1/*`), and generated-project deploys go through the Render API (Feature A), not a second Blueprint service. `projects/render.yaml` is a template for generated projects (`test-shop` static site), not this repo's deploy config.

## Could not verify (read-only limits of this slice)

- **Live Render dashboard state:** whether the dashboard's start command / `NODE_OPTIONS` / env vars match `render.yaml` (the dashboard value wins on a Blueprint-detached service — `render.yaml:28–32` warns of this). This is exactly where M1 would bite if the service was created manually from the README. Needs dashboard access (browser task by the parent).
- **Recent merges `043f127`, `5061437`, `723aa3d`, `6d305fb`:** which files each touched could not be checked — no `git` access in this read-only audit. No finding in this slice is attributed to any of them; M1's staleness dates from the R3 precompile change, not from a specific recent merge I could confirm.
- **Live service behaviour:** that the deployed service actually runs the plain-Node bundle (vs tsx), the live `/api/health` response, and Render's current default Node version (relevant to L2). All need a live check.
- **`server.ts` middle (lines ~901–4199) was not read in full:** route-handler bodies were spot-checked only where they touch startup/config (CORS, auth, `/api/health`, `/api/ready`, `/projects` static mounts, verify-build). Env vars consumed only inside `server/agent/*` modules (e.g. deploy/GitHub helpers) were cross-checked against `render.yaml` via the `README.md` §2 env table, not by an exhaustive `process.env` scan of every module.
