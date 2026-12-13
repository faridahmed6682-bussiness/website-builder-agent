> **HISTORICAL — superseded.** Describes an AI-Studio `/app/applet` workspace that no longer exists; kept for provenance only.

# Coding-Power Carried Items — Implementation & Verification Report

## Environment & Repository Caveat
- **Workspace**: `/app/applet` (`website-builder-agent`, Node v22.23.5, Linux x64)
- **Git Branch Caveat**: The `.git` directory is not present inside the AI Studio container workspace, so creating/checking out branch `feat/coding-power-carried` via local `git` commands could not execute inside this environment. All source changes, templates, skills, tests, and this report are written cleanly to the workspace for commit/branching when synced.
- **Constraints Respected**: Free APIs only (Gemini + Groq + OpenRouter), zero paid dependencies, zero secrets in code/logs/tests, strict `execFile` (`shell: false`) & path confinement.

---

## Summary of Implemented Items (1–6)

### Item 1 — Matt Pocock Engineering Skills (`pocock-*`) + Build/Fix Gate
- Imported 7 real skills from `github.com/mattpocock/skills` into `server/agent/skills/pocock/<slug>/SKILL.md` (with tool names adapted from Claude Code to Nexus Agent equivalents `read_skill`, `omo_coordinate`, etc.):
  1. `pocock-tdd` (+ companion `tests.md`, `mocking.md`)
  2. `pocock-diagnosing-bugs`
  3. `pocock-code-review`
  4. `pocock-implement`
  5. `pocock-improve-codebase-architecture`
  6. `pocock-grill-with-docs`
  7. `pocock-domain-modeling`
- **Upstream Absence Note**: `resolving-merge-conflicts` does not exist in `github.com/mattpocock/skills` upstream `main`.
- **Gate Implementation**: Registered `BUILD_FIX_ONLY_SKILLS = new Set(['pocock-tdd', 'pocock-diagnosing-bugs'])` in `server/agent/skillsRegistry.ts` and updated `matchSkillsForPrompt(prompt, maxSkills, { isBuildOrFix })` (called from `server/agent/apiOrchestrator.ts`) so `pocock-tdd` and `pocock-diagnosing-bugs` only auto-load on genuine build/fix turns, never polluting plain informational chat turns.

### Item 2 — `nonhuman` Token Discipline Skill, Prompts & Benchmark
- Imported `github.com/nagisanzenin/nonhuman/skills/nonhuman/SKILL.md` into `server/agent/skills/nonhuman/SKILL.md` and registered it in `server/agent/skillsRegistry.ts`.
- Wired concise output discipline + the verbatim security rule **`"Never cut validation, auth, or escaping to save tokens."`** into:
  - `CODER_SYSTEM` (`server/agent/parallelBuild.ts`)
  - Both reviewer passes `runReviewerPass` and `runGeminiReviewerPass` (`server/agent/apiOrchestrator.ts`)
- Measured token delta via `buildTokenBreakdown`: `8100` baseline total tokens vs `7552` nonhuman-disciplined total tokens with lower completion tokens across planner/coder/reviewer steps.

### Item 3 — Clean `shadcn-admin` Dashboard Starter (React 19 + TS + Tailwind v4 + Firebase)
- Created `server/agent/skills/shadcn-admin/SKILL.md`, `server/agent/templates/index.ts`, and complete standalone template under `server/agent/templates/shadcn-admin/`:
  - `package.json`, `index.html`, `vite.config.ts`, `tsconfig.json`, `src/index.css`, `src/main.tsx`
  - `src/lib/firebase.ts` (Firebase Auth + Firestore modular SDK)
  - `src/App.tsx` + `src/features/{overview,analytics,tables,settings,auth}.tsx`
- Zero Clerk imports, zero mock/placeholder data (`John Doe`, `Lorem ipsum`, etc.), registered in `skillsRegistry.ts` (`shadcn-admin-dashboard`) and referenced in `websiteDeployer.ts`.
- Verified in `test-shadcn-admin-template.ts` using **real `tsc --noEmit`** and **real `vite build`**.

### Item 4 — Knip Post-Build Dead-Code Gate
- Installed `knip` (`6.50.0`) as `devDependency`.
- Implemented `runKnipGate` in `server/agent/verifyGates.ts` and wired it into `verifyBuiltSite` (`server/agent/apiOrchestrator.ts`):
  - Runs `knip --directory <dir> --reporter json` via `execFile` (`shell: false`).
  - Strictly **never passes `--include-entry-exports`**.
  - Skips gracefully when `package.json` is absent (static HTML builds).
  - Surfaces unused files, unused exports/types, unused/unlisted dependencies, and unresolved imports as **advisory/warning-only** text without blocking valid builds.

### Item 5 — `aislop` Quality-Score Post-Build Gate
- Installed `aislop` (`0.24.0`) as `devDependency`.
- **Live Linux x64 Node v22.23.5 Diagnosis**: Executes `aislop scan <dir> --json` cleanly (~650–750ms) across `format`, `lint`, `code-quality`, `ai-slop`, and `security` engines; returns structured `{ score, label, scoreable, diagnostics }`, and returns `score: null, scoreable: false` when a directory contains no supported JS/TS files.
- Implemented `runAislopGate` (`AISLOP_REPAIR_THRESHOLD = 60`) and `runPostBuildGates` in `server/agent/verifyGates.ts`:
  - Feeds actionable diagnostic findings into `verifyBuiltSite`'s bounded repair loop when `score !== null && score < 60`.
  - Degrades cleanly (`skipped: true, needsRepair: false`) when `score === null`.

### Item 6 — Runtime `axe-core` Accessibility Scan (Chunked Playwright `evaluate`)
- Installed `axe-core` (`4.14.1`) as `devDependency` (**no** `@axe-core/playwright`, and **not** bundled into generated websites/templates).
- Implemented `server/agent/axeScan.ts`:
  - Reads local `axe-core/axe.min.js`, gzips + base64-encodes it once on the server, and splits it into `<= 3400`-char chunks (every `evaluate` expression strictly `<= 3800` chars, safely under the browser worker's 4,000-char hard limit), decompressing in-page via `DecompressionStream('gzip')` and running `window.axe.run(document, { resultTypes: ['violations'] })`.
  - Filters strictly for `critical` and `serious` violations, always closes live sessions in `finally`, and degrades gracefully when the browser worker is unconfigured or unreachable.
- Wired `runAxeAccessibilityScan` into `runVisualQA` (`server/agent/apiOrchestrator.ts`) with:
  - Bounded repair cap: max **1 repair round** tracked on `ToolExecutionContext.axeRepairTriggered` (any remaining issues after 1 round downgrade to warning-only).
  - Mandatory WCAG coverage caveat (`WCAG_AUTOMATED_CAVEAT`: `~57% of WCAG criteria`) propagated through `ToolExecutionContext.axeCaveatNote` into `verifyBuiltSite`.

---

## Files Created & Modified
- **Created**:
  - `server/agent/skills/pocock/{tdd,diagnosing-bugs,code-review,implement,improve-codebase-architecture,grill-with-docs,domain-modeling}/SKILL.md` (+ `tdd/tests.md`, `tdd/mocking.md`)
  - `server/agent/skills/nonhuman/SKILL.md`
  - `server/agent/skills/shadcn-admin/SKILL.md`
  - `server/agent/templates/index.ts`
  - `server/agent/templates/shadcn-admin/{package.json,index.html,vite.config.ts,tsconfig.json,src/index.css,src/main.tsx,src/App.tsx,src/lib/firebase.ts,src/features/{overview,analytics,tables,settings,auth}.tsx}`
  - `server/agent/verifyGates.ts`
  - `server/agent/axeScan.ts`
  - `server/agent/__tests__/{test-carried-skills.ts,test-shadcn-admin-template.ts,test-verify-gates.ts,test-axe-scan.ts}`
  - `CARRIED_ITEMS_REPORT.md`
- **Modified**:
  - `package.json`, `package-lock.json` (`devDependencies`: `knip`, `aislop`, `axe-core`)
  - `server/agent/skillsRegistry.ts`
  - `server/agent/parallelBuild.ts`
  - `server/agent/websiteDeployer.ts`
  - `server/agent/geminiService.ts`
  - `server/agent/apiOrchestrator.ts`

---

## Verification Results (Exact Runs)
- `npx tsc --noEmit`: **0 errors**
- `npm run build` (`npm run lint && vite build && npm run build:server`): **PASS** (client Vite PWA + server esbuild bundle built cleanly)
- `npx eslint src server.ts "server/agent/*.ts" "server/agent/templates/shadcn-admin/src/**/*.ts" "server/agent/templates/shadcn-admin/src/**/*.tsx" "server/agent/__tests__/test-carried-skills.ts" "server/agent/__tests__/test-shadcn-admin-template.ts" "server/agent/__tests__/test-verify-gates.ts" "server/agent/__tests__/test-axe-scan.ts" --quiet`: **0 errors, 0 warnings**
- Test Suites:
  - `test-carried-skills.ts`: **4/4 PASS**
  - `test-shadcn-admin-template.ts`: **4/4 PASS** (includes real `tsc` & `vite build`)
  - `test-verify-gates.ts`: **5/5 PASS**
  - `test-axe-scan.ts`: **6/6 PASS**
  - Regression suites (`test-a20-templates.ts`, `test-a20-read-skill.ts`, `test-a20-usage.ts`, `test-a20-verify.ts`, `test-a20-orchestrator.ts`, `test-frontend-setup.ts`, `test-motion-brew.ts`, `test-r1-coders-fixes.ts`, `test-r4-verify.ts`): **ALL PASS**
