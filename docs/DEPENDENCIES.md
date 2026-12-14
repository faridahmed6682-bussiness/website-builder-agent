# Dependency notes (Pass-2 B25/B30 tracking)

Tracked deferrals so they have an owner and a re-check trigger, not
just a comment that can rot:

- **npm audit non-gating in CI** until the transitive tar/glob
  advisories under `@railway/cli` are triaged/overridden.
  Re-check: every Dependabot major for `@railway/cli`.
- **GitHub Actions tag-pinned, not SHA-pinned.** SHAs must be
  verified against the registry before pinning; Dependabot watches
  github-actions weekly (grouped).
- **Unmaintained MCP servers** (`@modelcontextprotocol/server-github`,
  `@stripe/mcp`): accepted for now, credential scope minimised
  (allow-listed repos; Stripe restricted key + write gate).
  Successors: official GitHub MCP server, hosted Stripe MCP.
  Detail: `docs/MCP.md`.
- **Install scripts enabled** (7 packages: @firebase/util,
  @google/genai, @railway/cli, es5-ext, esbuild, fsevents,
  protobufjs). `ignore-scripts` needs a verified rebuild allowlist
  (`npm rebuild esbuild @railway/cli`) on a fresh install first.
  Rationale also in `.npmrc`.
- **Deprecated tooling:** eslint 9.39.5 is lockfile-flagged
  unsupported (dev only). Take the eslint major deliberately, not
  via grouped Dependabot.
- **Licenses:** mostly MIT/Apache-2.0/ISC. Non-permissive or
  unclear: `@sentry/mcp-server` FSL-1.1-ALv2, `axe-core` +
  `lightningcss*` MPL-2.0, sequential-thinking + `@codesandbox/nodebox`
  "SEE LICENSE IN LICENSE", `limiter` no license field. Fine for
  internal use; review before any redistribution.
- **Duplicate versions** (~78 names, e.g. express 4+5, zod 3+4,
  MCP SDK 1.0.1+1.32.2) arrive mostly via the 8 MCP packages.
  No `overrides` yet; dedupe only where a major is proven compatible.
- **Build-only packages stay in `dependencies`**
  (@tailwindcss/vite, @vitejs/plugin-react, tailwindcss,
  vite-plugin-pwa, vite): the worker seeds user-project builds from
  the repo `node_modules` at runtime (verifyExecutor), so they are
  runtime-used, not build-only. Render installs `--include=dev`
  regardless.
- **`undici` is a direct dependency** (exact pin): SSRF DNS pinning
  must not ride on a transitive tree.
- **`@typescript/native` (TS 7) is in `dependencies`**: production
  verify spawns `node_modules/.bin/tsc`. The `typescript` alias
  (TS 6 API for typescript-eslint) also ships a `tsc` bin via
  `@typescript/old`; npm links the direct dependency's bin, and
  `test-pass1-f8-config` pins the placement.
