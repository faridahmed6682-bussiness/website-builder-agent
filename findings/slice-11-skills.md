> **HISTORICAL (2026-12-02 audit)** — most findings here are long fixed; do not read as current truth. Current audit state lives in the pass reports.

# Slice 11 — Skills registry audit (site main 6d305fb)

## Summary (3 lines)
- Files read (read-only): `server/agent/skillsRegistry.ts` (~7,809 lines, sampled spans 1–1246, 3000–3200, 5200–5400, 7300–7809 + tail helpers), `server/agent/geminiService.ts` (~5,281 lines, paged throughout), `server/agent/nexusTools.ts` (~2,815 lines, declarations + executors + dispatcher), plus `server/agent/skills/` directory listings (spot checks).
- Findings: 0 Critical, 2 High, 3 Medium, 7 Low. Counts verified by hand: CORE_TOOL_NAMES = 96 exactly, nexusTools = 57 exactly with all 57 dispatching, serverTools = 114 (not 98 as one comment claims); registry size estimated 620–646 by density, exact 646 NOT provable from the file text.
- Biggest gap: `getNexusSystemInstruction` / the TOOL & SKILL ROUTING MATRIX does **not** exist in `geminiService.ts` at this main, so the matrix half of this slice could not be verified from the assigned files at all.

## Critical
None proven.

## High

### H1 — `getNexusSystemInstruction` / TOOL & SKILL ROUTING MATRIX is not in `geminiService.ts` — matrix unverified
- **File:line:** `server/agent/geminiService.ts` (whole file, ~5,281 lines; no such export found in any paged chunk)
- **What breaks:** The task premise is that the matrix lives in `geminiService.ts`. It does not: the file contains tool declarations, `serverTools`, `CORE_TOOL_NAMES`, guard helpers, and `executeServerTool` (which ends the file). No `getNexusSystemInstruction` function and no "ROUTING MATRIX" text were observed in any chunk read. Consequence: **every** matrix skill/tool name is unverified — a stale or misspelled matrix entry would silently misroute the model, and this slice cannot rule that out. The agent loops still function (skills resolve via `read_skill`, tools via CORE), so this is not a live outage, but the routing contract itself is unchecked.
- **Fix:** Locate the matrix (likely `server/agent/apiOrchestrator.ts` — guess, not verified) and re-run this slice against that file; or move `getNexusSystemInstruction` into `geminiService.ts` next to the tools it routes. Do not assert matrix coverage until a slice has read the actual matrix text.
- **Regression?** No — not a reappearance of a 4x-audit item; it is a scope/premise gap at this main. Merge attribution (043f127 / 5061437 / 723aa3d / 6d305fb) could not be verified: no git access is permitted for this slice.

### H2 — `getSkillByName` resolves by first-substring match, so an inexact skill name silently returns the wrong skill
- **File:line:** `server/agent/skillsRegistry.ts:~7745` (`getSkillByName`: `s.name.toLowerCase() === normalized || s.name.toLowerCase().includes(normalized)`)
- **What breaks:** `read_skill` with a plausible-but-inexact name returns the *first* registry entry whose name merely contains the query, in registry order — not the closest skill and with no warning. Examples provable from the registry order: `read_skill('frontend')` returns `frontend-design`, not `frontend-developer` (the skill `frontend-design` itself says "React apps: also read the fuller `frontend-developer` skill before writing code"); `read_skill('test')` returns `testing` ahead of `test-driven-development` / `webapp-testing`; `read_skill('code')` returns `code-review` ahead of `code-architect` / `code-explorer`. User-visible impact: the model follows the wrong skill's instructions and builds with the wrong procedure, while believing it read the right skill. (The empty-name guard noted in the `L10` comment is present and correct — that part is not broken.)
- **Fix:** Exact match first; on no exact match, return an error listing close matches (exact-prefix / edit-distance candidates) instead of first-substring. At minimum, never substring-match when more than one name contains the query.
- **Regression?** No — no 4x-audit comment cites this; the substring fallback looks original.

## Medium

### M1 — ~600 of ~646 skills are 5-line stubs; `read_skill` returns only the stub, and the real procedure needs a second `view_file` call the model may skip
- **File:line:** `server/agent/skillsRegistry.ts:~3000–5400` (generated `aitmpl` / `voltagent` / `agent-skills` blocks, e.g. `backend-architect`, `playwright`, `content-quality-editor`); executor `server/agent/geminiService.ts:~3900` (`case 'read_skill'` returns the registry `skill` object as-is)
- **What breaks:** A generated entry's instructions are: description line + "Follow this skill's full procedure…" + "Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text)" + verify + "Full verbatim text: `server/agent/skills/<cat>/<name>/SKILL.md` — read it with `view_file` before following this skill." The returned text references "the adaptation notes in the full text" that the model has **not** seen yet, and the actual procedure only arrives if the model makes a second `view_file` call. If the model treats the stub as the whole skill (the common failure mode the stub itself warns about in other skills), it proceeds with no real procedure — the skill effectively does nothing. Only the ~34 hand-written skills (`frontend-design`, `planning-mode`, `bd-*-frontend`, etc.) carry real instructions inline.
- **Fix:** Have the `read_skill` executor inline the referenced `SKILL.md` content into the returned skill (read the file server-side, cap the bytes), or at minimum make the stub's first line an explicit stop instruction ("STOP — call `view_file` on the SKILL.md path first; do not act on this stub alone"). Verify the pointer target exists for every entry (see "Could not verify").
- **Regression?** No — design predates the 4x audit; not a fixed-then-rebroken item.

### M2 — Short triggers (≤2 chars) over-fire in `matchSkillsForPrompt`, and duplicated triggers double-score
- **File:line:** `server/agent/skillsRegistry.ts:~7770` (`matchSkillsForPrompt`: `score += t.length >= 6 ? 2 : 1` per trigger hit, `text.includes(t)`); triggers e.g. `gemini-api` (~line 95, triggers include `'ai'`), `frontend-design` (~line 15, triggers include `'ui'`)
- **What breaks:** `text.includes('ai')` matches almost any English prompt (`said`, `email`, `again`, `detail`, `available`…); `includes('ui')` matches `build`, `guide`, `suit`…. A 1–2-char trigger therefore scores on nearly every prompt, so `matchSkillsForPrompt` can rank generic skills (`gemini-api`, `frontend-design`) into the top 3 ahead of a specifically-matching skill. Separately, many generated entries repeat their first trigger (`airflow`, `ansible`, `apache-spark`, `argocd`, `clickhouse`, `playwright`, `plotly`, `polars`, `seoagent`, `screenshot`, `spreadsheet`, `templates`, `yeet`, `xlsx-official` — all observed in sampled spans), and the scorer adds per trigger occurrence, so a duplicated ≥6-char trigger scores +4 instead of +2, biasing selection toward those entries.
- **Fix:** Drop triggers shorter than 3–4 chars (or require word-boundary matching for them), and dedupe each skill's `triggers` array (or dedupe at load in `matchSkillsForPrompt`). Note: the call site of `matchSkillsForPrompt` is outside the assigned files, so live impact is unconfirmed — the scoring flaw itself is proven by the code.
- **Regression?** No.

### M3 — Short-trigger over-fire is compounded by name-part bonus using the same substring rule (see M2)
- Folded into M2 — kept as a separate note: `matchSkillsForPrompt` also adds +1 per hyphen-split name part ≥4 chars appearing anywhere in the prompt (`name.split('-')`, `text.includes(part)`), so e.g. part `design` fires on any prompt containing "design". Combined with M2, generic skills dominate ambiguous prompts. Same fix as M2 (word-boundary matching for name parts).

## Low

### L1 — Stale count in comment: "98 serverTools" is actually 114
- **File:line:** `server/agent/geminiService.ts:~1225` (STEP 4 comment: "The Gemini path used to send all 98 serverTools declarations on every call")
- **What breaks:** Nothing at runtime — comment drift only. Hand count of the `serverTools` array literal: 57 geminiService declarations (39 primary + 8 claw + 6 legacy + 4 memory/jobs) + 57 `nexusTools` = **114**. The same comment's "18 tools NOT in this set" arithmetic is still correct (114 − 96 = 18), and the 18-name exclusion list was verified name-by-name against `CORE_TOOL_NAMES`.
- **Fix:** Change "98" to "114" in that comment.

### L2 — Several skills name tools that are NOT in `CORE_TOOL_NAMES`, with no warning that they need the text-JSON fallback
- **File:line:** `server/agent/skillsRegistry.ts` — `ultraworkers-claw-harness` (~line 290: names `claw_doctor`, `claw_status`, `claw_acp`, `claw_prompt`), `omx-structured-execution` (~line 330: names `omx_protocol`), `figma-import` (~line 130: implies `figma_import`), `focus-mode` (~line 140); `server/agent/geminiService.ts:~1225` STEP 4 comment documents the exclusion
- **What breaks:** Those tools exist as declarations + executors but are excluded from native declarations, so a model following the skill text natively cannot call them; it must use the text-JSON fallback (`KNOWN_TOOL_NAMES` in `apiOrchestrator.ts`). The STEP 4 comment acknowledges this for the claw skill ("as it already did on the OpenAI path"), but the skill text itself never says so — a model that tries the native call fails or hallucinates the result.
- **Fix:** Add one line to each affected skill's instructions ("these tools are not in the native tool list — call them via the text-JSON fallback") or drop the tool names from the skill text. Documented tradeoff, so Low.

### L3 — `gemini-api` skill names model `gemini-3.8-flash`, which does not match the recorded calling model `gemini-3.8-live`
- **File:line:** `server/agent/skillsRegistry.ts:~95` ("Use 'gemini-3.8-flash' (or 'gemini-3.1-flash-lite' for high-throughput)")
- **What breaks:** Could not verify whether `gemini-3.8-flash` is a real model (no API/web check in this slice); memory records the calling model as `gemini-3.8-live` and the default as `gemini-3.1-flash-lite`. If `gemini-3.8-flash` does not exist, the model will fail model selection when following this skill.
- **Fix:** Confirm the model id against the live provider list and correct the skill (and check the other generated skills for model names — most say nothing specific, this one is the exception observed).
- **Regression?** Unknown — could not verify.

### L4 — `desh_api` tax slabs use a ৳350,000 tax-free threshold, vs the ৳4 lakh Finance Act 2026 limit recorded in memory
- **File:line:** `server/agent/nexusTools.ts:~700` (`TAX_SLABS: [[350000, 0.0], [450000, 0.05], …]`, used by `incomeTax`)
- **What breaks:** Spotted while verifying tool declarations; strictly outside this slice's scope (tool executor, not a skill). If the ৳4 lakh figure is correct for AY 2026-27, `desh_api tax <monthly>` under-states the tax-free limit and over-states tax for incomes between ৳3.5–4 lakh/year. Needs the owning slice / a tax-source check to confirm.
- **Fix:** Verify against the Finance Act 2026 slabs and update `TAX_SLABS` if confirmed; do not change on memory alone.

### L5 — `bd-blog-frontend` describes two RSS mechanisms; the shipped `rss.xml` was not verified
- **File:line:** `server/agent/skillsRegistry.ts:~7710` (`bd-blog-frontend` rule 2: "the blog template ships its own rss.xml … the server generates rss.xml from posts.json at deploy time")
- **What breaks:** The skill asserts both a shipped `rss.xml` and a server-generated one that "overwrites the shipped one". Whether the shipped file exists in the templates, and which one actually wins at deploy, could not be verified from the assigned files (templates are outside this slice). If the shipped file does not exist, the "feed link stays live" claim is false for a base-URL-less blog.
- **Fix:** Confirm the template ships `rss.xml` and the deploy-time overwrite order; reconcile the skill text with whichever is true.

### L6 — `generate_image` executor falls back to a random Picsum photo labelled "generated successfully"
- **File:line:** `server/agent/geminiService.ts:~4700` (`case 'generate_image'`: final fallback returns `https://picsum.photos/seed/…` with description "High-resolution graphic asset generated successfully")
- **What breaks:** Edge of this slice (tool executor, not a skill). A random stock photo is presented as a generated asset — the same fake-content class the `frontend-design` skill forbids ("no fake content"). The model/user cannot tell the image is not what was asked for.
- **Fix:** Label the fallback honestly ("stock photo fallback — image generation unavailable") or return an error instead of a fake success.

### L7 — `bd-shop-frontend` gives no product-image rules, unlike `bd-media-frontend`
- **File:line:** `server/agent/skillsRegistry.ts:~7690` (`bd-shop-frontend` rules 1–6: pages, config, cart, COD form, WhatsApp, SEO — no image rule)
- **What breaks:** `frontend-design` rule 8 and `bd-media-frontend` rule 3 require real photos, srcset, dimensions, lazy loading; the shop skill never mentions product images, so a shop build can ship emoji-only or placeholder product images while still "following the skill". Minor: the skill's "no fake products" line covers text, not images.
- **Fix:** Add one rule to `bd-shop-frontend` mirroring `bd-media-frontend` rule 2–3 for product photos (real photos only, srcset + dimensions + lazy, no placeholder images).

## Verified OK (code-proven, no action)
- **CORE_TOOL_NAMES = 96 exactly** (`geminiService.ts:~1290`, hand-counted: 25 + 11 + 4 + 56 nexus). Every one of the 96 has a declaration in `serverTools`/`nexusTools` and an executor case in `executeServerTool` (40 non-nexus cases all observed, including `read_skill`, `manage_task`, `run_command`, `plan`, `webFetch`) or via the nexus delegation below. `bolt_actions` is the single nexus tool correctly excluded (57 − 1 = 56).
- **nexusTools = 57 exactly** (`nexusTools.ts:~300–1240`, hand-counted declarations), and `executeNexusTool` (`nexusTools.ts:~2770`) dispatches **all 57** with a real executor each; its `default:` returns an error (`Unknown Nexus tool`), not a fake success.
- **Nexus delegation runs before the switch** (`geminiService.ts:~3615`: `if (NEXUS_TOOL_NAMES.has(name)) return await executeNexusTool(...)`), with a comment stating exactly why — so the switch's fake-success `default:` (`{ success: true, message: 'Tool ${name} executed.' }`) is unreachable for nexus names. The 17 non-CORE executors that stay in `executeServerTool` were all observed as cases.
- **ServerTools = 114** (57 + 57); the 18-name exclusion list in the STEP 4 comment matches `CORE_TOOL_NAMES` exactly (4 legacy aliases + 7 claw + 5 stubs/wrappers + `schedule` + `bolt_actions`).
- **`read_skill` description is generated from the registry** (`geminiService.ts:~630`: `` `${CODING_SKILLS_REGISTRY.length} skills … ${...map(s => s.name).join(', ')}` ``) — the 2026-11-27 fix noted in its comment holds; the model always sees the current list, and no hardcoded skill count exists in these files.
- **`getSkillByName` empty-name guard present** (L10 comment): `''` returns `undefined` instead of matching everything.
- **BD skills are real, detailed, and mutually consistent:** `bd-shop-frontend`, `bd-blog-frontend`, `bd-business-frontend`, `bd-media-frontend` (registry tail, `~7690–7745`) each specify exact pages, shared JS/CSS, localStorage keys, validation rules (BD phone `01XXXXXXXXX`, delivery ৳60/৳120, free over ৳1000, booking slots 10:00–20:00, Friday closed, admin passcode ≥4 chars, map allowlist OSM/Google-embed only, lightbox keyboard trap, theme key `gallery-theme-v1`), and all forbid invented phone/payment numbers — consistent with the fake-number cleanup. Order-id patterns agree (`ORD-…` shop, `BK-…` business "same pattern as the shop's ORD- ids"). `frontend-design` rule 9 correctly cross-references `frontend-developer`, which exists in the registry.
- **Skill→tool references spot-checked OK:** `github-import-migration` (`install_applet_package`, `compile_applet`, `lint_applet`, `restart_dev_server`), `debugging-error-analysis` (`debug_error_analysis`, `code_execution_sandbox`), `multi-file-context-diff` (`read_multiple_files`, `compute_file_diff`, `git_diff`), `testing` (`code_execution_sandbox`, `compile_applet`, `lint_applet`, `verify_live_preview`, `github_issues`, `github_pull_request`, `github_actions`, `save_lesson`), `code-review` (`view_file`, `read_multiple_files`, `compile_applet`, `lint_applet`, `verify_live_preview`), `security-audit` (`detect_secrets`), `image-generation` (`generate_image`), `threejs` (`install_applet_package`), `planning-mode` (`ask_question`) — all named tools exist as declarations + executors.
- **Referenced `SKILL.md` paths exist for spot-checked entries:** `server/agent/skills/aitmpl/backend-architect/SKILL.md` and `server/agent/skills/superpowers/using-superpowers/SKILL.md` (+ its `references/` dir) both present; sampled directory names match sampled registry names across `superpowers`, `aitmpl`, `voltagent`, `anthropic`.
- **No duplicate skill names observed** in sampled spans; no placeholder/lorem text observed in any hand-written skill; no skill ships fake data except as noted (L3/L6).

## Could not verify (needs a mechanical pass or files outside this slice)
- **Exact registry count (646 pin):** density estimate from paged reads is 620–646 (104 skills in lines 1–1246; ~16 per 200 lines in the 3000s and 5200s; 38 in lines 7300–~7790). No literal "646" appears in the three assigned files, and the count was not verified mechanically (no exec/grep permitted). A one-command count of `name: '` occurrences is needed to pin it.
- **Whether `aitmpl-agents` / `cal1888` / `ok-skills` / `code-review` categories have registry entries:** directories for all four exist under `server/agent/skills/` (~70 / ~31 / ~16 / ~7 subdirs), and the `SkillDefinition` category union includes all four — but no entry with those categories was observed in the sampled spans (1–1246, 3000–3200, 5200–5400, 7300–7809). Entries may exist in the unread spans (1247–3000, 3200–5200, 5400–7300). If they do not exist, those on-disk skills are dead content unreachable via `read_skill`.
- **Whether every referenced `SKILL.md` exists:** only 2 directories spot-checked. A missing file would make that skill's stub pointer dead (see M1).
- **ROUTING MATRIX contents:** `getNexusSystemInstruction` is not in `geminiService.ts` (see H1); matrix skill/tool names, dead-matrix-names, and matrix↔template consistency were therefore not checked.
- **Merge attribution:** whether any finding traces to 043f127, 5061437, 723aa3d or 6d305fb could not be verified without git access (prohibited for this slice). No finding below is a known 4x-audit (313 findings) item reappearing: adjacent code carries R1–R4 fix comments (e.g. L10 empty-name guard, STEP 4 allowlist), and none of H1–L7 matches a cited fixed item.
- **`matchSkillsForPrompt` live impact:** its call site is outside the assigned files; the scoring flaws (M2/M3) are proven in the function itself, but whether any turn actually calls it was not established.
- **Template consistency beyond the skill text:** whether the shop/blog/business/media templates the BD skills describe actually implement the stated pages/keys (e.g. shipped `rss.xml`, L5) — templates are outside this slice.
