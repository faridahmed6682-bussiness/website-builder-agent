# Dependency notes (Pass-2 B25/B30, Pass-3 C25 tracking)

**Node pin (C25-H1): 24.22.1** in render.yaml (both services), CI
and `.nvmrc`; root `engines` `^24.22.1 || >=26.12.1` (whole-tree
intersection: @firebase/* >=24.12, sequential-thinking >=24,
search-console ^22.23.4||^24.22.1||>=26.12.1). `engine-strict=true`
means npm ci EBADENGINEs on anything else;
`scripts/check-node-engines.mjs` fails CI with the package named if
a bump raises a floor past the pin. A hand-set dashboard
NODE_VERSION overrides render.yaml — must read 24.22.1 on both
services. Node 26.12.1+ is admitted by engines but NOT yet tested
in CI (exact-pin deploy runtime is the tested one).

Tracked deferrals so they have an owner and a re-check trigger, not
just a comment that can rot:

- **npm audit non-gating in CI** until the transitive tar/glob
  advisories under `@railway/cli` / workbox are triaged/overridden
  (C25-L1: tar 6.2.1, glob 11.1.0 deprecated-flagged; overrides need
  a compat proof on a fresh install first). **Expiry 2027-01-14**:
  gate it, override, or re-date with the blocker. Re-check also on
  every Dependabot major for `@railway/cli`.
- **GitHub Actions SHA-pinned** (C24-M6, 2026-12-14; v4 tag SHAs
  verified via git ls-remote). Dependabot watches github-actions
  weekly (grouped) and updates the pins.
- **Unmaintained MCP servers** (`@modelcontextprotocol/server-github`,
  `@stripe/mcp`): accepted residual (C25-M3), exact-pinned,
  credential scope minimised (allow-listed repos; Stripe restricted
  key + write gate). Successors: official GitHub MCP server (stdio
  binary vendoring), hosted Stripe MCP. **Re-check by 2027-01-14**;
  any advisory on nested sdk 1.0.1 / zod 3 is an immediate trigger.
  Detail: `docs/MCP.md`.
- **Install scripts enabled** (7 packages: @firebase/util,
  @google/genai, @railway/cli, es5-ext, esbuild, fsevents,
  protobufjs). `ignore-scripts` needs a verified rebuild allowlist
  (`npm rebuild esbuild @railway/cli`) on a fresh install first;
  CI now verifies the install-script products (esbuild + railway
  `--version`) after every fresh `npm ci`. **Re-check by
  2027-01-14.** Rationale also in `.npmrc`.
- **Deprecated tooling:** eslint 9.39.5 is lockfile-flagged
  unsupported (dev only); typescript-eslint peers allow ^10, so the
  major is takeable deliberately, not via grouped Dependabot.
  eslint CI step is non-gating with a 10-min step timeout until
  **2027-01-14** (strictTypeChecked backlog), then gate or re-date.
- **Licenses:** mostly MIT/Apache-2.0/ISC. Non-permissive or
  unclear: `@sentry/mcp-server` FSL-1.1-ALv2 (source-available,
  competing-use restriction — review if the site is ever offered as
  a competing hosted product), `axe-core` + `lightningcss*` MPL-2.0,
  sequential-thinking + `@codesandbox/nodebox` "SEE LICENSE IN
  LICENSE", `limiter` no license field, `caniuse-lite` CC-BY-4.0
  (attribution: caniuse-lite data by Alexis Deveria / Fyre, CC BY
  4.0), `intersection-observer` W3C-20150513. Fine for internal
  use; review before any redistribution.
- **Duplicate versions** (79 names, e.g. express 4+5, zod 3+4,
  MCP SDK 1.0.1+1.32.2, minimatch x5) arrive mostly via the 8 MCP
  packages. No `overrides` yet; dedupe only where a major is proven
  compatible. knip/knip:prod gate on --max-issues ratchets so the
  unused-export count cannot grow silently (C30-M1).
- **Build-only packages stay in `dependencies`**
  (@tailwindcss/vite, @vitejs/plugin-react, tailwindcss,
  vite-plugin-pwa, vite): the worker seeds user-project builds from
  the repo `node_modules` at runtime (verifyExecutor), so they are
  runtime-used, not build-only. Render installs `--include=dev`
  regardless.
- **`undici` is a direct dependency** (exact pin): SSRF DNS pinning
  must not ride on a transitive tree.
- **`@typescript/native` (TS 7) is in `dependencies`** and spawned
  by explicit path `node_modules/@typescript/native/bin/tsc`
  (lint scripts, geminiService, verifyExecutor) — `.bin/tsc` is a
  bin-collision winner vs `@typescript/old` (C25-M2) and must not
  decide the compiler version. `test-pass1-f8-config` also asserts
  `.bin/tsc --version` reports 7.x.
- **Exact pins** (C25-L5): MCP + runtime-critical directs
  (sequential-thinking, supabase, context7, firebase, @google/genai,
  tsx, plus the already-exact github/stripe/sentry/search-console/
  railway/undici) are exact so a lockfile regeneration cannot
  silently pull a new engines floor; the engines guard above is
  the second line. Dependabot still proposes bumps.
