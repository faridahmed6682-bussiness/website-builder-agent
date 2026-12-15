# Gemini skills (upstream verbatim)

Source: https://github.com/google-gemini/gemini-skills — Apache License
2.0 (full text in `LICENSE` beside this file).
Version installed: commit e9035ea4a51f2711b0e8c78570338f49668f666e
(2026-12-14), fetched 2026-12-15.

The four skill directories below are byte-for-byte copies of the
upstream `skills/<name>/SKILL.md` files (plus the two
`references/migration.md` files upstream ships beside
`gemini-api-dev` and `gemini-live-api-dev`). Do NOT edit them in
place; if upstream changes, re-copy the files and note the new commit
here.

Skills (4):
- gemini-api-dev — Gemini API development (text, chat, multimodal,
  image/video/audio, function calling, structured output, migration
  from generateContent) in Python and TypeScript.
- gemini-live-api-dev — Gemini Live API real-time bidirectional
  streaming (audio/video/text, voices, VAD, session management).
- gemini-api-cli — the `gemini-api` shell CLI for media generation,
  file/YouTube analysis, transcription, Deep Research, sandboxed
  agents.
- gemini-omni-flash-api — Gemini Omni Flash generative video editing
  and text/image/video-referenced video generation.

Not copied: upstream helper scripts (`gemini-omni-flash-api/scripts/`,
the CLI installer `gemini-api-cli` mentions). The skill texts may
reference them; they do not exist in this repo — use this app's own
tools instead (the read_skill fence says the same to the model).

How they are wired into this site: each skill also has an entry in
`server/agent/skillsRegistry.ts` (category `gemini`) with a condensed
summary in the existing registry style. The registry entry points
back to the verbatim file here, which `read_skill` inlines
server-side (paged with SkillOffset past 32 KiB). For current API
details beyond the vendored text, the agent also has the
`gemini-docs` MCP server (`mcp_gemini_docs_gemini_search_docs` /
`mcp_gemini_docs_gemini_get_doc`, keyless read-only) — search there
before trusting a remembered model name or parameter.
