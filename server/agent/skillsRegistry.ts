export interface SkillDefinition {
  name: string;
  category: 'design' | 'migration' | 'backend' | 'ai' | 'realtime' | 'spatial' | 'workflow' | 'superpowers' | 'aitmpl' | 'voltagent' | 'anthropic' | 'aitmpl-agents' | 'agent-skills' | 'cal1888' | 'ok-skills' | 'code-review' | 'pocock' | 'addyosmani' | 'nonhuman' | 'ponytail' | 'gemini';
  description: string;
  triggers: string[];
  instructions: string;
}

export const CODING_SKILLS_REGISTRY: SkillDefinition[] = [
  {
    name: 'frontend-design',
    category: 'design',
    description: 'Universal design constitution and domain-specific guidelines for production-grade web apps, dashboards, games, and landing pages.',
    triggers: ['website', 'landing page', 'dashboard', 'ui', 'redesign', 'store', 'portfolio', 'game'],
    instructions: `# Frontend Design Skill
1. Anti-AI Slop Rules:
   - Avoid generic purple/blue gradients and repetitive card grids with identical pill badges (Zero-pill discipline).
   - Establish real typographic hierarchy, high-contrast color surfaces, intentional spacing, and responsive breakpoints.
   - Use domain-appropriate visual identity (editorial, industrial, glassmorphic, fintech, retro-arcade, etc.).
2. 100% Interactive Completeness:
   - Every tab, filter, search bar, modal, drawer, form, and button MUST actually work with real state transitions.
   - Never leave dead links, placeholder "// TODO" actions, or unstyled elements.
3. Mobile-first at 360px — no overflow:
   - Design mobile-first: the page MUST fit 360px wide with NO horizontal scrolling and NO content cut off at the viewport edge.
   - Use fluid layouts (flex/grid, minmax, clamp); never a fixed px width wider than the smallest screen; check the 360px render before calling the build done.
4. Accessibility:
   - Semantic HTML (header/nav/main/section/footer, real buttons and inputs — never divs pretending to be controls).
   - Every input has a visible label, every image has alt text, keyboard navigation works (sane Tab order, visible focus ring), and text contrast stays readable.
   - Verify-fail rules (the builder's verify step enforces these, so write code that passes): <html lang="bn"> (or "en") on every page; exactly one <h1> per page; every <button> has an accessible name (visible text, aria-label, or an <img> with alt inside); every form control has a <label> (a <label for=id>, a wrapping <label>, or aria-label); body text vs background contrast at least WCAG AA 4.5:1 whenever both colours are declared in CSS.
5. Loading / empty / error states:
   - Every async surface (fetch, search, submit, login) shows a loading state, an empty state when there is no data, and a clear error state on failure — never a blank page.
6. No placeholders, no fake data:
   - Complete working code only — no "// TODO", "lorem ipsum", placeholder text, dummy numbers, or fake content. Every control does something real.
7. Clear file structure:
   - One responsibility per file (index + styles + scripts, or components by feature); never a giant single file once the app grows.
8. Media & Assets:
   - Use generate_image_pollinations (free, labelled) for hero visuals or bespoke illustrations — generate_image only when it is in your tool list (owner shared backend), and clean inline SVGs or Lucide icons for UI controls.
   - Images are right-sized: every <img> carries srcset + sizes (responsive widths), width + height (no layout shift), loading="lazy" + decoding="async" (the hero image may use loading="eager"), and real alt text describing the picture. No image asset over 500 KB, no page over 1 MB total — the verify step flags both. Never put a synchronous third-party <script src> in <head> (Tailwind Play CDN is the one exception); use defer or load at the end of <body>.
9. React apps: also read the fuller \`frontend-developer\` skill before writing code. React apps with animation: also read \`motion-brew-components\` (real animated components — never hand-roll them).`
  },
  {
    name: 'github-import-migration',
    category: 'migration',
    description: 'Execute-First migration protocol for cloning and booting GitHub repositories in Node.js 22 / Vite / Express on port 3000.',
    triggers: ['github', 'clone', 'repo', 'import', 'migrate', 'repository'],
    instructions: `# GitHub Import & Migration Skill
1. Triage & Clone:
   - Clone target repo using run_command ('git clone <url> <dir>') and inspect package.json + directory tree via view_file / list_dir.
2. Package Manager Normalization:
   - Remove bun.lock, yarn.lock, pnpm-lock.yaml; convert resolutions -> overrides; remove packageManager / preinstall scripts.
   - Install dependencies using install_applet_package or install_applet_dependencies (npm only).
3. Runtime & Port 3000 Constraints:
   - Ensure dev server binds to host '0.0.0.0' and port 3000.
   - Replace incompatible native addons (bcrypt -> bcryptjs, node-sass -> sass) and mock external DBs if offline.
4. Verification Loop:
   - Run compile_applet and lint_applet together, fix any missing imports or type errors, then run run_build + run_tests for the project's own build/test scripts, then call restart_dev_server.`
  },
  {
    name: 'github-import-rewrite',
    category: 'migration',
    description: 'Cross-framework rewrite protocol when an imported project uses an unsupported runtime or mobile framework (Flutter, Python, Go, React Native).',
    triggers: ['rewrite', 'python', 'django', 'flask', 'fastapi', 'flutter', 'react-native', 'go'],
    instructions: `# GitHub Cross-Framework Rewrite Skill
1. Catalog core endpoints, data models, UI routes, and authentication flows from the source repo.
2. Target Stack: Vite + React + TypeScript + Tailwind CSS + Express (server.ts) on port 3000.
3. Reimplement core 3-5 workflows cleanly with in-memory or local persistence, verify with compile_applet + lint_applet + run_build + run_tests.`
  },
  {
    name: 'gemini-api',
    category: 'ai',
    description: 'Coding patterns and model selection for @google/genai TypeScript SDK (streaming, function calling, structured output, image/audio).',
    triggers: ['gemini', 'genai', 'ai', 'llm', 'chatbot', 'streaming', 'function calling'],
    instructions: `# Gemini API (@google/genai) Skill
1. Always use the modern '@google/genai' SDK (never legacy '@google/generative-ai').
2. Keep GEMINI_API_KEY strictly server-side behind '/api/*' Express routes.
3. Use 'gemini-3.8-flash' (or 'gemini-3.1-flash-lite' for high-throughput) for text/multimodal/tool calling.
4. Sanitize chat turn alternation (user -> model -> user) and avoid empty text parts to prevent protobuf errors.`
  },
  {
    name: 'gemini-interactions-api',
    category: 'ai',
    description: 'Patterns for Deep Research agent and Live API real-time audio. NOTE: this app has no video/music generation tool — do not promise Omni video or Lyria output.',
    triggers: ['interactions api', 'deep research', 'omni', 'live api', 'lyria', 'video generation'],
    instructions: `# Gemini Interactions API Skill
1. Use server-side proxy routes for Interactions API and Deep Research workflows. Video/music generation is NOT available in this app.
2. Stream progress events over SSE ('text/event-stream') to keep the frontend responsive during long-running tasks.`
  },
  {
    name: 'pwa-integration',
    category: 'workflow',
    description: 'Full Progressive Web App (PWA) compliance: manifest.webmanifest, Service Worker offline caching, icons, and install prompt.',
    triggers: ['pwa', 'offline', 'service worker', 'manifest', 'installable', 'mobile app'],
    instructions: `# PWA Integration Skill
1. Provide valid manifest.webmanifest (name, short_name, start_url, display: 'standalone', theme_color, 192x192 & 512x512 icons).
2. Register Service Worker (sw.js) with network-first for HTML documents and cache-first for static assets.
3. Listen for 'beforeinstallprompt' on window and provide a working Install App button + offline indicator.`
  },
  {
    name: 'applet-seo',
    category: 'design',
    description: 'Configures SEO meta tags, OpenGraph social cards, Twitter cards, canonical URLs, and Schema.org JSON-LD.',
    triggers: ['seo', 'meta', 'opengraph', 'og:', 'json-ld', 'schema.org', 'social card'],
    instructions: `# Applet SEO Skill
1. Sync <title>, <meta name="description">, og:title, og:description, og:type, twitter:card in index.html.
2. Add semantic HTML5 landmarks (<header>, <main>, <article>, <footer>) and JSON-LD structured data when building public web apps.`
  },
  {
    name: 'firebase-integration',
    category: 'backend',
    description: 'Integrates Firebase Auth and Firestore with secure firestore.rules, RBAC, and real-time listeners.',
    triggers: ['firebase', 'firestore', 'auth', 'login', 'rbac', 'rules', 'persistent database'],
    instructions: `# Firebase & Firestore Integration Skill
1. Initialize Firebase client cleanly from config without exposing admin service accounts.
2. Write strict 'firestore.rules' enforcing 'request.auth != null', ownership checks ('request.auth.uid == resource.data.userId'), and role validation.
3. Use real-time 'onSnapshot' or async Firestore queries with proper error handling.`
  },
  {
    name: 'cloudsql-setup',
    category: 'backend',
    description: 'PostgreSQL / Drizzle ORM schema design (src/db/schema.ts), relational modeling, and parameterized queries.',
    triggers: ['postgres', 'postgresql', 'sql', 'drizzle', 'relational', 'database', 'schema'],
    instructions: `# Cloud SQL / PostgreSQL & Drizzle Skill
1. Define normalized tables and foreign keys in 'src/db/schema.ts' using 'drizzle-orm/pg-core'.
2. Keep all DB connections and queries strictly on the server ('server.ts' / 'server/*'), never in browser code.
3. Always use parameterized Drizzle queries or prepared statements to prevent SQL injection.`
  },
  {
    name: 'cloudsql-execute-sql',
    category: 'backend',
    description: 'Executes SQL statements on the database instance for DQL/DML operations, seeding, data queries, and debugging.',
    triggers: ['execute sql', 'sql query', 'seed database', 'run query', 'query data', 'sql statement'],
    instructions: `# Cloud SQL Execute SQL Skill
1. Use 'cloudsql_execute_sql' for DQL/DML operations (SELECT, INSERT, UPDATE, DELETE).
2. Do not use for destructive DROP TABLE or DROP DATABASE operations.
3. Always verify table schema with 'src/db/schema.ts' before writing complex joins.`
  },
  {
    name: 'cloudsql-update-schema',
    category: 'backend',
    description: 'Updates and validates database schema in src/db/schema.ts and ensures type safety across queries.',
    triggers: ['update schema', 'drizzle schema', 'db migration', 'drizzle push', 'schema update'],
    instructions: `# Cloud SQL Update Schema Skill
1. Keep table definitions synchronized in 'src/db/schema.ts'.
2. Export all tables and relation schemas with strict TypeScript infer types.
3. Re-verify the app build with compile_applet and lint_applet, plus run_build and run_tests for the project's own scripts, after schema updates.`
  },
  {
    name: 'figma-import',
    category: 'design',
    description: 'Converts attached Figma designs, screenshots, or design tokens into production-ready React + Tailwind CSS code.',
    triggers: ['figma', 'figma design', 'import figma', 'figma.com', 'design mockup', 'design screenshot'],
    instructions: `# Figma Import Skill
1. Analyze color palette, typography hierarchy, responsive container widths, and grid layouts from Figma specs.
2. Port to clean React functional components using Tailwind CSS classes.
3. Ensure every button, input, drawer, and modal in the design has real interactive state.`
  },
  {
    name: 'focus-mode',
    category: 'workflow',
    description: 'Applies surgical edits to specific CSS selectors or selected UI components without modifying surrounding code.',
    triggers: ['focus mode', 'css selector', 'edit element', 'targeted edit', 'selected element', 'highlighted component'],
    instructions: `# Focus Mode Skill
1. When user selects a specific element (by CSS selector, ID, or class), locate its exact lines in the target file.
2. Use 'replace_file_content' to make a single contiguous edit to that component only.
3. Preserve all existing event handlers, state bindings, and props of surrounding sibling elements.`
  },
  {
    name: 'real-time-and-multi-user',
    category: 'realtime',
    description: 'Real-time WebSockets, SSE live sync, multiplayer game loops, and collaborative canvases.',
    triggers: ['websocket', 'realtime', 'multiplayer', 'chat', 'collaborative', 'live sync'],
    instructions: `# Real-Time & Multi-User Skill
1. Multiplex WebSockets on the same HTTP server on port 3000 (never open a separate port).
2. Keep authoritative state on the server and broadcast typed delta events to connected clients.`
  },
  {
    name: 'threejs',
    category: 'spatial',
    description: '3D WebGL scenes using Three.js, lighting, PBR materials, OrbitControls, shaders, and animation loops.',
    triggers: ['3d', 'threejs', 'three.js', 'webgl', 'shader', 'mesh', 'canvas 3d'],
    instructions: `# Three.js 3D Spatial Skill
1. Install 'three' and '@types/three' via install_applet_package before importing.
2. Configure WebGLRenderer with antialias, responsive ResizeObserver, ACESFilmicToneMapping, and dispose geometries/materials on unmount.`
  },
  {
    name: 'google-maps-platform',
    category: 'spatial',
    description: 'Interactive maps, geolocation, route planning, places search, and geocoding.',
    triggers: ['map', 'google maps', 'gps', 'location', 'coordinates', 'directions', 'routing'],
    instructions: `# Google Maps Platform Skill
1. KEYLESS EMBEDS FIRST (free-only, no card): use keyless iframe embeds ONLY — OpenStreetMap export/embed.html or Google Maps embed (www.google.com/maps/embed, or www.google.com/maps with output=embed; maps.google.com also works). Validate the URL against that allowlist and reject everything else — never fake a map with a static image, and never require an API key. When no embed URL is set, show the "not set yet" note with where to paste the embed link.
2. Load the Maps JS API ONLY when the owner explicitly provides a billing-enabled key — never reach for a key by default; Leaflet/OpenStreetMap is the fallback when no key is given.
3. Handle browser geolocation permission gracefully with manual coordinate/address fallback.`
  },
  {
    name: 'oauth-integration',
    category: 'backend',
    description: 'Third-party OAuth2 popup flows (GitHub, Discord, Spotify, Strava) compatible with iframe sandboxing.',
    triggers: ['oauth', 'third-party login', 'github login', 'spotify', 'discord'],
    instructions: `# Third-Party OAuth Skill
1. In iframe environments, open OAuth in a popup window and communicate completion back via 'window.opener.postMessage'.
2. Use 'SameSite=None; Secure' cookies and validate state parameter to prevent CSRF.`
  },
  {
    name: 'workspace-integration',
    category: 'backend',
    description: 'Google Workspace APIs (Drive, Docs, Sheets, Calendar, Gmail) using client-side OAuth tokens + Bearer headers.',
    triggers: ['google drive', 'google sheets', 'google calendar', 'gmail', 'google docs', 'workspace'],
    instructions: `# Google Workspace Integration Skill
1. Obtain Google Workspace access tokens client-side via OAuth2 token flow; never store client secrets in browser code.
2. Pass tokens to backend routes via 'Authorization: Bearer <token>' headers when server proxying is needed.`
  },
  {
    name: 'shadcn-ui',
    category: 'design',
    description: 'Composable accessible UI primitives with Tailwind CSS, Radix-style keyboard navigation, and clean token theming.',
    triggers: ['shadcn', 'radix', 'dialog', 'dropdown', 'popover', 'accessible ui'],
    instructions: `# shadcn/ui Component Skill
1. Build modular, accessible components using 'clsx' + 'tailwind-merge' ('cn()' helper in src/lib/utils.ts).
2. Support keyboard escape/focus handling on dialogs, drawers, and dropdown menus.`
  },
  {
    name: 'image-generation',
    category: 'ai',
    description: 'Visual asset strategy: choosing between generate_image, inline SVGs, and verified static assets.',
    triggers: ['image', 'illustration', 'banner', 'avatar', 'logo', 'icon', 'generate_image'],
    instructions: `# Image Generation & Asset Strategy Skill
1. Use 'generate_image_pollinations' (free, labelled Pollinations) for hero banners, product visuals, avatars, and bespoke illustrations; 'generate_image' only when declared (owner shared backend).
2. Use Lucide icons or crisp inline SVGs for UI icons, badges, and vector logos.`
  },
  {
    name: 'planning-mode',
    category: 'workflow',
    description: 'Clarifying ambiguous user requests with ask_question and producing structured architectural implementation plans before coding.',
    triggers: ['plan', 'architecture', 'clarify', 'design first', 'spec'],
    instructions: `# Planning Mode & Focus Mode Skill
1. When requirements are ambiguous or multi-faceted, call 'ask_question' with concise plain-text questions and 2-6 short options.
2. Outline clear architectural decisions (files to create/edit, data models, verification steps) before writing code.
3. In Focus Mode (when a user targets a specific CSS selector or UI element), apply surgical edits via 'replace_file_content' without disturbing unrelated sections.

## BACKEND RULE — FRONTEND-ONLY BY DEFAULT (user rule, never override)
4. DEFAULT BUILDS ARE FRONTEND-ONLY (HTML/CSS/JS/React). Do NOT plan any backend, Auth, Firestore or Firebase work unless the user explicitly asked for backend or Firebase work. Never add Firebase "just in case".
5. If the request IMPLIES backend needs (login, saving user data, orders, user accounts) but the user did NOT say backend/Firebase: ask ONCE with ask_question ("Add a Firebase backend (login + database)?") and plan backend ONLY on yes. If no, plan frontend-only.
6. When backend work IS asked for, Firebase is the DEFAULT backend: plan Firebase-direct (browser → Firebase Auth + Firestore + Storage + Hosting), no Express. Express ONLY if the user explicitly says the word "Express" (or asks for a custom Node/Express server) — NEVER add an Express server on your own. If server logic is needed and the user did NOT ask for Express, plan Firebase Cloud Functions first — and ask before adding any server at all. (Cloning a repo that already contains Express is different: leave its code as-is.)`
  },
  {
    name: 'system-instructions-persona',
    category: 'workflow',
    description: 'Enforces a dedicated Developer Persona, target programming language (React, Node.js, Python, TypeScript), and strict coding standards.',
    triggers: ['persona', 'system instruction', 'typescript', 'python', 'react', 'nodejs', 'coding standard'],
    instructions: `# System Instructions & Developer Persona Skill
1. Adopt the active Developer Persona (e.g., Senior Full-Stack TypeScript/React, Node.js Backend Architect, Python Specialist).
2. Enforce clean modular architecture, strict TypeScript types, top-level imports, and idiomatic framework patterns.
3. Respect user-defined Custom System Instructions across all generated code, tool calls, and explanations.`
  },
  {
    name: 'structured-code-output',
    category: 'design',
    description: 'Formats generated code cleanly into fenced Markdown language blocks or strict JSON schemas.',
    triggers: ['json', 'markdown', 'format', 'schema', 'structured output', 'code block'],
    instructions: `# Structured Code Output Skill
1. Always wrap generated code in explicit language-tagged Markdown fences (\`\`\`tsx, \`\`\`ts, \`\`\`python, \`\`\`json, \`\`\`html) with clear file path headers.
2. When Structured JSON output is requested, return strictly valid JSON matching the requested schema without trailing prose.`
  },
  {
    name: 'multi-file-context-diff',
    category: 'migration',
    description: 'Reads multiple workspace files together, tracks line-by-line diffs, and preserves cross-file consistency.',
    triggers: ['multi-file', 'diff', 'compare', 'refactor', 'context', 'cross-file'],
    instructions: `# Multi-File Context & Diff Management Skill
1. Use 'read_multiple_files' or 'view_file' to load related frontend, backend, and type definition files before making cross-file edits.
2. Use 'compute_file_diff' or 'git_diff' to verify exact line changes and ensure imports, types, and API contracts stay synchronized.`
  },
  {
    name: 'debugging-error-analysis',
    category: 'workflow',
    description: 'Analyzes stack traces, compiler/lint logs, and runtime failures to diagnose root causes and apply verified fixes.',
    triggers: ['debug', 'error', 'bug', 'fix', 'stack trace', 'crash', 'exception', 'tsc'],
    instructions: `# Debugging & Error Analysis Skill
1. Call 'debug_error_analysis' to collect TypeScript/build diagnostics and inspect failing files.
2. Reproduce or verify logic inside 'code_execution_sandbox' when helpful.
3. Apply targeted surgical fixes via 'replace_file_content', then re-verify with 'compile_applet', 'lint_applet', 'run_build' and 'run_tests'.`
  },
  {
    name: 'ultraworkers-claw-harness',
    category: 'workflow',
    description: 'UltraWorkers Claw CLI agent harness integrating file operations, glob/grep search, shell execution, claw doctor, claw acp, claw prompt, and claw status.',
    triggers: ['claw', 'ultraworkers', 'harness', 'claw doctor', 'claw acp', 'claw status', 'claw prompt'],
    instructions: `# UltraWorkers Claw Code Harness Skill
1. Core Capabilities:
   - File Operations: view_file, write_to_file, replace_file_content, delete_file, move, list_dir.
   - Search: grep_search, find_by_name.
   - Shell Execution: run_command, manage_task, code_execution_sandbox.
2. Claw CLI Commands:
   - claw_doctor: Full local environment, configuration, and API connectivity health check.
   - claw_status: Session, loaded skills, background tasks, and memory status inspector.
   - claw_acp: Agent Client Protocol capability and session handshake manager.
   - claw_prompt: Structured task execution harness with configurable agent parameters.
   NOTE: claw_doctor, claw_status, claw_acp and claw_prompt are not in the native tool list — call them via the text-JSON fallback, not as native tool calls.
3. Local OpenAI-Compatible & Custom Provider Setup:
   - Works seamlessly with Google Gemini, OpenRouter, Groq, Cerebras, Mistral, and local OpenAI-compatible endpoints.`
  },
  {
    name: 'omo-multi-agent-coordination',
    category: 'workflow',
    description: 'OmO (oh-my-openagent) multi-agent coordination layer with specialized Architect, Executor, and Reviewer sub-agents, automated handoffs, and verification loops.',
    triggers: ['omo', 'oh-my-openagent', 'multi-agent', 'handoff', 'architect', 'executor', 'reviewer', 'consensus'],
    instructions: `# OmO (oh-my-openagent) Multi-Agent Coordination Skill
1. Sub-Agent Specialization:
   - Architect: Decomposes tasks, designs system architecture, defines API contracts, schemas, and file boundaries.
   - Executor: Implements files, writes code, manages dependencies, and applies surgical refactors.
   - Reviewer: Validates code quality, runs verification tools (tsc, lint, build), checks edge-cases, and tests in sandbox.
2. Automated Handoffs & Consensus:
   - Call 'omo_coordinate' to orchestrate handoffs between Architect -> Executor -> Reviewer.
   - Resolve disagreements via consensus voting and persist verified outputs.`
  },
  {
    name: 'omx-structured-execution',
    category: 'workflow',
    description: 'OmX (oh-my-codex) workflow and orchestration layer that translates high-level prompts into structured execution protocols with phased workstreams and verification.',
    triggers: ['omx', 'oh-my-codex', 'protocol', 'staged execution', 'parallel workstream', 'verification loop'],
    instructions: `# OmX (oh-my-codex) Structured Execution Skill
1. Protocol Transformation:
   - Call 'omx_protocol' to translate human instructions into a 3-phase execution blueprint:
     NOTE: omx_protocol is not in the native tool list — call it via the text-JSON fallback, not as a native tool call.
     * Phase 1: Problem Decomposition & Invariants Definition.
     * Phase 2: Parallel / Staged Workstream Execution Plan.
     * Phase 3: Persistent Verification Loop (tsc --noEmit, npm run build, runtime sandbox).
2. Execute workstreams sequentially or in parallel while maintaining strict cross-file type consistency.`
  },
  {
    name: 'clawhip-event-routing',
    category: 'workflow',
    description: 'ClawHip out-of-band event and notification router for Git commits, background tasks, GitHub issues & PRs, and agent milestones outside primary LLM context.',
    triggers: ['clawhip', 'event router', 'notification', 'git commit event', 'lifecycle', 'background event'],
    instructions: `# ClawHip Event & Notification Router Skill
1. Out-of-Band Routing:
   - Track background events (git commits, task completions, test results, PRs) via 'clawhip_router'.
   - Keep event logs out of the primary LLM context window to prevent context bloat and distraction.
2. Query event streams on demand when diagnosing regressions or verifying milestones.`
  },
  {
    name: 'code-review',
    category: 'workflow',
    description: 'Reviewer pass on the agent’s own generated code before it is presented as done: correctness, completeness, security, no secrets, no dead code, error handling.',
    triggers: ['review', 'code review', 'check my code', 'review the code', 'quality check', 'is this correct', 'pull request', 'pr review'],
    instructions: `# Code Review Skill
1. Review BEFORE presenting: read every file the build wrote (view_file / read_multiple_files) and check:
   - Correctness: does the code do what the user asked? Every button, form, tab and link works with real state — no dead handlers, no placeholder TODOs.
   - Completeness: all requested features present; no missing imports, no undefined variables, no half-written functions.
   - Errors: compile_applet + lint_applet pass and run_build + run_tests pass; the live preview loads (verify_live_preview) with no console errors.
2. Report findings as a short list (file:line — what is wrong — how to fix). Fix every finding, then re-verify. Never present code you have not reviewed.
3. On a PR (github_pull_request): review the diff the same way and post the findings as a PR comment before merging.`
  },
  {
    name: 'testing',
    category: 'workflow',
    description: 'Write and run tests for generated code: unit tests for logic, smoke tests for pages, and the verify-then-fix loop. A build is not done until its tests pass.',
    triggers: ['test', 'tests', 'testing', 'unit test', 'run the tests', 'check it works', 'verify', 'smoke test'],
    instructions: `# Testing Skill
1. Write tests for the logic you generate: pure functions get unit tests (run them with code_execution_sandbox); pages get a smoke test (load the preview, check the key elements exist, click the main action).
2. Run the tests with run_tests / run_build (the project's own scripts) or code_execution_sandbox / compile_applet / lint_applet / verify_live_preview. Read the actual output — never claim a test passed without running it.
3. On failure: fix, re-run, repeat (max 3 repair rounds, then report honestly). Record the failure + fix in lessons.md (save_lesson) so the same mistake is not repeated.
4. Bug-fix flow: failing test -> github_issues (file the bug, or log it) -> fix -> re-run tests -> github_pull_request -> github_actions (CI green) -> only then present as done.`
  },
  {
    name: 'security-audit',
    category: 'workflow',
    description: 'Detect secrets and common vulnerabilities in generated code: leaked API keys, XSS, injection, insecure storage, overly broad permissions.',
    triggers: ['security', 'security audit', 'vulnerability', 'secret', 'leaked key', 'xss', 'injection', 'safe', 'audit'],
    instructions: `# Security Audit Skill
1. Scan every generated file before presenting: grep for key-like literals (AIza, sk-, ghp_, xoxb-, AKIA, Bearer tokens, passwords) — a real key in code is a defect, never ship it. Use detect_secrets.
2. Check for common vulnerabilities: XSS (unescaped user input into innerHTML), injection (unsanitised input into queries/commands), secrets in URLs or logs, localStorage holding tokens, overly broad Firebase rules (allow read/write: if true on all paths).
3. Fix what you find: move secrets to env vars / the Keys tab, escape output, validate input, tighten rules. Re-scan after the fix.
4. Never write a real API key, token or password into generated code, config, logs or chat — keys come only from env vars or the Keys tab at runtime.`
  },
  {
    name: 'accessibility',
    category: 'workflow',
    description: 'Make built sites usable by everyone: semantic HTML, keyboard navigation, screen-reader labels, colour contrast, focus states. Check the built page against WCAG basics before presenting it.',
    triggers: ['accessible', 'accessibility', 'a11y', 'screen reader', 'keyboard navigation', 'contrast', 'wcag', 'aria'],
    instructions: `# Accessibility Skill
1. Build with semantic HTML first: <header>, <nav>, <main>, <section>, <footer>, real <button> and <a> (never a clickable <div>), <label> for every input, alt text for every image.
2. Keyboard: every interactive element reachable by Tab, visible focus state, no keyboard traps; modals trap focus and close with Escape.
3. Screen readers: aria-label on icon-only buttons, aria-live for status messages, headings in logical order (one h1), form errors announced.
4. Contrast & motion: text contrast at least 4.5:1 (3:1 for large text); never convey meaning by colour alone; honour prefers-reduced-motion.
5. Before presenting a build, run this check on the preview: Tab through the page once, check labels/alt/contrast. Fix what fails — an inaccessible build is not a finished build.`
  },
  {
    name: 'performance-optimization',
    category: 'workflow',
    description: 'Make built sites fast: small bundles, lazy images, no render-blocking bloat, fast first paint. Check the built page for the obvious performance mistakes before presenting it.',
    triggers: ['fast', 'performance', 'speed', 'slow', 'optimize', 'optimise', 'loading time', 'lighthouse', 'bundle size', 'lazy load'],
    instructions: `# Performance Optimization Skill
1. Keep it light: one CSS file, one JS bundle where possible; no framework for a simple page (vanilla HTML/CSS/JS beats a 200KB framework for a landing page). Tree-shake and minify before deploy.
2. Images: lazy-load below-the-fold images (loading="lazy"), width/height attributes to avoid layout shift, modern formats (WebP/AVIF) with fallbacks, never serve a 2MB photo as a thumbnail.
3. Fonts: system font stack first; if a web font is needed, use font-display: swap and at most two weights.
4. First paint: critical CSS inline, scripts deferred (defer/async), no render-blocking third-party scripts.
5. Before presenting a build, check the preview: total page weight, image sizes, and whether the page renders without waiting on slow requests. Fix the obvious bloat — a slow build is not a finished build.`
  },
  // ---- Superpowers skills (obra/superpowers v7.0.2, MIT) ----
  // Verbatim Markdown lives under server/agent/skills/superpowers/<name>/.
  // Registry instructions below are condensed summaries in the existing
  // registry style; the worker loads the full verbatim SKILL.md with
  // view_file before following the skill.
  {
    name: 'using-superpowers',
    category: 'superpowers',
    description: 'Meta-skill: at the start of any conversation, check whether a skill applies and invoke it before responding — even before clarifying questions. If there is even a 1% chance a skill applies, invoke it.',
    triggers: ['skill', 'skills', 'superpowers', 'use a skill'],
    instructions: `# Using Superpowers Skill
1. Before ANY response — including clarifying questions — check whether a skill applies to what the user is doing. If there is even a 1% chance one applies, invoke it.
2. Skill priority: invoke the most specific matching skill first; invoke supporting skills when the work crosses into their area.
3. Red flags: answering without checking skills, asking clarifying questions before invoking an obvious skill, treating a skill as optional guidance instead of a procedure to follow.
4. Subagents dispatched to execute a specific task ignore this skill — it applies to the main session only.
5. Full verbatim text: server/agent/skills/superpowers/using-superpowers/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'brainstorming',
    category: 'superpowers',
    description: 'Use before any creative work — new features, components, behaviour changes, or planning anything new: find out what the user actually wants, and why, before anything gets built.',
    triggers: ['brainstorm', 'brainstorming', 'new feature', 'new idea', 'before building', 'what do you want', 'explore options'],
    instructions: `# Brainstorming Skill
1. Do NOT start building on first belief about what the user wants — that belief is usually thinner than it feels. Ask first: what do they actually want, and why?
2. First message: ask what they know, look before asking (check the existing code/docs), then hold a conversation to pin down the goal, constraints, and non-goals.
3. Play the understanding back to the user and get confirmation before writing anything.
4. Size the work, then produce a written design the user approves.
5. Red flags: building without asking, assuming requirements, skipping the playback step.
6. Full verbatim text: server/agent/skills/superpowers/brainstorming/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'writing-plans',
    category: 'superpowers',
    description: 'Write implementation plans for a multi-step task from a spec: bite-sized tasks with exact files, names, signatures, and the tests that prove each task, for an engineer who has not seen the codebase.',
    triggers: ['implementation plan', 'write a plan', 'make a plan', 'spec', 'break down', 'breakdown', 'plan the work'],
    instructions: `# Writing Plans Skill
1. Scope check first: confirm the spec/requirements are complete enough to plan from; if not, ask.
2. Write for an engineer who has not seen this codebase or spec: exact files, exact names and signatures, exact values from the spec, exact tests that prove each task. DRY. YAGNI. TDD. Frequent commits.
3. Right-size tasks (bite-sized, each independently verifiable) with clear step granularity and a plan-document header stating the feature, constraints, and review focus.
4. Self-review the plan for gaps and ambiguity before handing it off; state how execution should proceed.
5. Full verbatim text: server/agent/skills/superpowers/writing-plans/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'subagent-driven-development',
    category: 'superpowers',
    description: 'Execute an implementation plan by dispatching a fresh implementer subagent per task, with a task review after each and a broad whole-branch review at the end.',
    triggers: ['subagent', 'subagents', 'implement the plan', 'execute the plan', 'delegate the plan', 'implementer'],
    instructions: `# Subagent-Driven Development Skill
1. Core principle: fresh subagent per task + task review (spec compliance + code quality) + broad final review = high quality, fast iteration.
2. Per task: dispatch a fresh implementer with precisely crafted context — never the session history. Handle its report, review the task, run the fix loop on failures, then complete the task.
3. Choose the right model per task; keep your own context for coordination only.
4. Final review of the whole branch at the end, then finish per the finishing-a-development-branch skill.
5. Full verbatim text: server/agent/skills/superpowers/subagent-driven-development/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'executing-plans',
    category: 'superpowers',
    description: 'Execute an implementation plan inline in the current session, task by task, when no subagent tool is available or the user chose inline execution; one fresh-context review of the whole branch at the end.',
    triggers: ['execute plan', 'follow the plan', 'work the plan', 'inline execution', 'do the plan myself'],
    instructions: `# Executing Plans Skill
1. Execute the plan yourself, task by task, in this session: no implementer subagent per task, no reviewer per task.
2. Task loop: take the task, work its steps, honour the completion contract, complete the task — then move to the next.
3. One fresh-context review of the whole branch at the end, then finish.
4. Common rationalizations to reject: skipping the completion contract, batching tasks to save time, reviewing as you go instead of a final review.
5. Full verbatim text: server/agent/skills/superpowers/executing-plans/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'test-driven-development',
    category: 'superpowers',
    description: 'Write the test first, watch it fail, write minimal code to pass. If you did not watch the test fail, you do not know if it tests the right thing.',
    triggers: ['tdd', 'test-driven', 'test first', 'red green refactor', 'write a failing test', 'test before code'],
    instructions: `# Test-Driven Development Skill
1. RED: write a failing test first. Verify RED — watch it fail. If it does not fail, the test is wrong.
2. GREEN: write minimal code to pass. Verify GREEN — watch it pass.
3. REFACTOR: clean up, keeping tests green. Repeat.
4. Good tests: small, focused, deterministic, testing behaviour not implementation. On a bug fix, write the failing test that reproduces the bug before fixing.
5. Red flags: writing implementation first, tests that never failed, tests that pass for the wrong reason.
6. Full verbatim text: server/agent/skills/superpowers/test-driven-development/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'using-git-worktrees',
    category: 'superpowers',
    description: 'Start feature work in an isolated workspace: detect existing isolation first, prefer native worktree tools, fall back to manual git worktrees; verify a clean baseline.',
    triggers: ['worktree', 'worktrees', 'isolated workspace', 'separate workspace', 'isolate the work'],
    instructions: `# Using Git Worktrees Skill
1. Detect existing isolation first: if already in an isolated workspace, work there — never fight the harness.
2. Prefer native worktree tools; fall back to manual git worktrees only when no native tool exists.
3. Set up the project in the new workspace (install, configure), then verify a clean baseline before starting work.
4. Report the workspace path and baseline state.
5. Full verbatim text: server/agent/skills/superpowers/using-git-worktrees/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'dispatching-parallel-agents',
    category: 'superpowers',
    description: 'Use for 2+ independent tasks with no shared state or sequential dependencies: dispatch focused agents in parallel with precisely crafted context, then review and integrate.',
    triggers: ['parallel', 'independent tasks', 'multiple tasks at once', 'at the same time', 'concurrent', 'in parallel'],
    instructions: `# Dispatching Parallel Agents Skill
1. Identify independent domains: tasks with no shared state and no sequential dependencies. Sequential work must stay sequential.
2. Create focused agent tasks with precisely crafted instructions and exactly the context each needs — never the session history.
3. Dispatch in parallel, then review each result and integrate.
4. When NOT to use: tasks sharing state, tasks depending on each other results, or work where coordination cost exceeds the saving.
5. Full verbatim text: server/agent/skills/superpowers/dispatching-parallel-agents/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'requesting-code-review',
    category: 'superpowers',
    description: 'Dispatch a code reviewer subagent to catch issues before they cascade; review early, review often — before completing tasks, major features, or merging.',
    triggers: ['code review', 'review my code', 'review the code', 'check my work', 'before merging', 'get a review'],
    instructions: `# Requesting Code Review Skill
1. Review early, review often: request review when completing tasks, implementing major features, or before merging.
2. Dispatch a reviewer subagent with precisely crafted context for evaluation — never the session history.
3. Core principle: catch issues before they cascade; a review that finds nothing is still worth it.
4. Red flags: skipping review to save time, reviewing only at the end, handing the reviewer the whole session instead of a focused brief.
5. Full verbatim text: server/agent/skills/superpowers/requesting-code-review/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'receiving-code-review',
    category: 'superpowers',
    description: 'When receiving code review feedback: verify before implementing, ask before assuming — technical correctness over performative agreement or blind implementation.',
    triggers: ['review feedback', 'reviewer said', 'review comments', 'address review', 'reviewer feedback', 'respond to review'],
    instructions: `# Receiving Code Review Skill
1. Core principle: verify before implementing. Ask before assuming. Technical correctness over social comfort.
2. Forbidden responses: performative agreement, blind implementation, defensive dismissal.
3. Handling unclear feedback: ask what the reviewer means before changing code. Source-specific handling: weigh feedback from the user, external reviewers, and automated tools differently.
4. YAGNI check for "professional" features the reviewer suggests; push back with evidence when the feedback is wrong, and acknowledge correct feedback plainly.
5. Full verbatim text: server/agent/skills/superpowers/receiving-code-review/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'verification-before-completion',
    category: 'superpowers',
    description: 'Before claiming work is complete, fixed, or passing: run the verification commands and confirm the output. Evidence before assertions, always.',
    triggers: ['done', 'complete', 'finished', 'fixed it', 'passing', 'claim complete', 'is it done'],
    instructions: `# Verification Before Completion Skill
1. Iron law: evidence before claims, always. Never claim work is complete, fixed, or passing without running the verification commands and reading their output.
2. The gate: run the applicable checks (build, tests, preview) and confirm success in the output before any success claim, commit, or PR.
3. Common failures: claiming from memory, trusting a partial run, verifying a different thing than the claim.
4. Red flags: "should be done", "probably works", presenting without verifying.
5. Full verbatim text: server/agent/skills/superpowers/verification-before-completion/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'systematic-debugging',
    category: 'superpowers',
    description: 'When facing any bug, test failure, or unexpected behaviour: find the root cause before attempting fixes. Symptom fixes are failure.',
    triggers: ['bug', 'debug', 'debugging', 'error', 'failing', 'broken', 'not working', 'unexpected', 'root cause', 'why is it failing'],
    instructions: `# Systematic Debugging Skill
1. Iron law: ALWAYS find root cause before attempting fixes. Symptom fixes are failure.
2. Four phases: (1) root cause investigation — reproduce and observe; (2) pattern analysis — what changed, what is common; (3) hypothesis and testing — one hypothesis at a time, tested; (4) implementation — fix the cause, verify the fix.
3. Red flags: guessing a fix, changing several things at once, fixing without reproducing.
4. When the process reveals no root cause, say so and widen the investigation instead of inventing one.
5. Full verbatim text: server/agent/skills/superpowers/systematic-debugging/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'finishing-a-development-branch',
    category: 'superpowers',
    description: 'When implementation is complete and tests pass: verify tests, detect environment, determine base branch, present merge options (merge locally / push + PR / keep as-is), execute, clean up.',
    triggers: ['finish the branch', 'merge the branch', 'create a pr', 'open a pull request', 'wrap up', 'integrate the work', 'ship it'],
    instructions: `# Finishing a Development Branch Skill
1. Verify tests first, then detect the environment, then determine the base branch.
2. Present options to the user: merge locally, push and create a PR, or keep as-is — and execute the choice. If asked to discard the work, confirm explicitly first.
3. After merging, verify tests on the merged result before cleaning up the workspace.
4. Announce at start that this skill is being used.
5. Full verbatim text: server/agent/skills/superpowers/finishing-a-development-branch/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'writing-skills',
    category: 'superpowers',
    description: 'Create, edit, or verify skills: writing skills is TDD applied to process documentation — test the skill with subagents before deploying.',
    triggers: ['write a skill', 'new skill', 'create a skill', 'edit a skill', 'skill design', 'test a skill'],
    instructions: `# Writing Skills Skill
1. Writing skills IS test-driven development applied to process documentation: the iron law is the same — test before deploying.
2. Skill types: technique (how-to), pattern (mental model), reference (documentation/API). Match the form to the failure the skill prevents.
3. Directory structure: SKILL.md plus references/, prompts/, templates/ as needed; keep the skill self-contained where possible.
4. Test all skill types with subagents before deployment; common rationalization to reject: "this skill is too simple to test".
5. Full verbatim text: server/agent/skills/superpowers/writing-skills/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'diagnosing-superpowers',
    category: 'superpowers',
    description: 'Use when a superpowers session went wrong and the user wants to know why — repeated work, ignored plans, stumbles, poor results, a skill that did not fire — or wants a bug report for the superpowers maintainers.',
    triggers: ['went wrong', 'why did it take so long', 'too expensive', 'repeated work', 'ignored the plan', 'skill did not fire', 'diagnose the session', 'bug report'],
    instructions: `# Diagnosing Superpowers Skill
1. Pin down with the user what went wrong in the session — repeated work, ignored plans, stumbles, poor results, a skill that did not fire, cost/time complaints — for the current session or a past one identified by id or path.
2. Read the transcripts on disk and report what happened with evidence. You report; you do not diagnose superpowers — whoever triages the bundle or issue decides the cause.
3. Hard rules: evidence over speculation, quote the transcript, never invent what happened.
4. Full verbatim text: server/agent/skills/superpowers/diagnosing-superpowers/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'backend-architect',
    category: 'aitmpl',
    description: 'Backend system architecture and API design specialist: greenfield service design, monolith decomposition, API paradigm selection, microservice boundaries, database schemas, scalability and observability.',
    triggers: ['backend architecture', 'api design', 'microservices', 'service design', 'monolith', 'database schema', 'scalability'],
    instructions: `# Backend system architecture and API design specialist
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/backend-architect/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'backend-developer',
    category: 'aitmpl',
    description: 'Build server-side APIs, microservices and backend systems: robust architecture, scalability planning, production-ready implementation with tests and API docs.',
    triggers: ['backend', 'api', 'server', 'endpoint', 'microservice', 'rest api', 'websocket'],
    instructions: `# Build server-side APIs, microservices and backend systems
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/backend-developer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'cli-ui-designer',
    category: 'aitmpl',
    description: 'CLI interface design specialist: terminal-inspired user interfaces built with modern web technologies, CLI aesthetics, terminal themes and command-line UX patterns.',
    triggers: ['cli', 'terminal ui', 'terminal', 'command line ui', 'cli design'],
    instructions: `# CLI interface design specialist
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/cli-ui-designer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'code-architect',
    category: 'aitmpl',
    description: 'Design feature architectures on top of an existing codebase: analyze patterns and conventions, then deliver an implementation blueprint with exact files, components, data flows and build sequence.',
    triggers: ['feature design', 'architecture', 'blueprint', 'design feature', 'implementation plan', 'where to build'],
    instructions: `# Design feature architectures on top of an existing codebase
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/code-architect/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'code-explorer',
    category: 'aitmpl',
    description: 'Deeply analyze existing codebase features: trace execution paths, map architecture layers, understand patterns and abstractions, document dependencies before new development.',
    triggers: ['explore codebase', 'understand code', 'trace', 'how does this work', 'codebase map', 'find feature'],
    instructions: `# Deeply analyze existing codebase features
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/code-explorer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'devops-engineer',
    category: 'aitmpl',
    description: 'DevOps and infrastructure specialist: CI/CD, deployment automation, cloud operations, pipeline setup, monitoring, security implementation and deployment optimization.',
    triggers: ['devops', 'ci/cd', 'deployment', 'pipeline', 'github actions', 'render', 'railway', 'monitoring'],
    instructions: `# DevOps and infrastructure specialist
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/devops-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'frontend-developer',
    category: 'aitmpl',
    description: 'Build complete frontend applications (React/Vue/Angular): component architecture, state management, responsive Tailwind styling, WCAG accessibility, Vitest + Testing Library coverage.',
    triggers: ['frontend', 'react', 'vue', 'angular', 'component', 'ui build', 'tailwind'],
    instructions: `# Build complete frontend applications (React/Vue/Angular)
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/frontend-developer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'fullstack-developer',
    category: 'aitmpl',
    description: 'Build complete features spanning database, API and frontend layers as one cohesive unit, with end-to-end integration testing across all layers.',
    triggers: ['fullstack', 'full stack', 'end to end feature', 'database api frontend', 'build feature'],
    instructions: `# Build complete features spanning database, API and frontend layers as one cohesive unit, with end-to-end integration testing across all layers.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/fullstack-developer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'mobile-app-developer',
    category: 'aitmpl',
    description: 'Native iOS and Android mobile development: offline-first architecture, push notifications, biometric auth, performance targets, platform-specific UX.',
    triggers: ['mobile app', 'android app', 'native app', 'offline sync', 'push notifications', 'biometric'],
    instructions: `# Native iOS and Android mobile development
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/mobile-app-developer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'mobile-developer',
    category: 'aitmpl',
    description: 'Cross-platform mobile development (React Native / Flutter): 80%+ code sharing with native performance, offline-first architecture, deep linking, push, CI/CD to stores.',
    triggers: ['react native', 'flutter', 'cross-platform', 'mobile', 'app store', 'play store'],
    instructions: `# Cross-platform mobile development (React Native / Flutter)
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/mobile-developer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'release-manager',
    category: 'aitmpl',
    description: 'Plan and coordinate a software release: cut a release branch, audit what ships, write release notes, version and tag the build, prepare a rollback plan and post-release verification.',
    triggers: ['release', 'release notes', 'version', 'tag', 'changelog', 'hotfix', 'semver'],
    instructions: `# Plan and coordinate a software release
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/release-manager/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'voltagent-code-reviewer',
    category: 'voltagent',
    description: 'Comprehensive code review agent: code quality, security vulnerabilities and best practices, with structured findings for the Coder to fix.',
    triggers: ['code review', 'review code', 'review diff', 'review pr', 'code quality'],
    instructions: `# Comprehensive code review agent
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/voltagent-code-reviewer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'voltagent-architect-reviewer',
    category: 'voltagent',
    description: 'Architecture review specialist: evaluate system design decisions, architectural patterns and technology choices at the macro level.',
    triggers: ['architecture review', 'design review', 'review architecture', 'tech choices', 'system design'],
    instructions: `# Architecture review specialist
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/voltagent-architect-reviewer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'voltagent-surgeon-reviewer',
    category: 'voltagent',
    description: 'Ruthlessly prioritized code review: only real problems — bugs, money-losing logic, maintenance traps — ranked by blast radius, zero style opinions, clear ship/no-ship verdict.',
    triggers: ['ship or no-ship', 'ship verdict', 'critical review', 'review only real bugs', 'surgeon review'],
    instructions: `# Ruthlessly prioritized code review
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/voltagent-surgeon-reviewer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'voltagent-debugger',
    category: 'voltagent',
    description: 'Advanced debugging specialist: diagnose and fix bugs, identify root causes of failures, analyze error logs and stack traces to resolve issues.',
    triggers: ['debug', 'bug', 'fix bug', 'root cause', 'stack trace', 'error log', 'crash'],
    instructions: `# Advanced debugging specialist
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/voltagent-debugger/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'voltagent-qa-expert',
    category: 'voltagent',
    description: 'Quality assurance strategy: test planning across the entire development cycle, quality metrics analysis to improve overall software quality.',
    triggers: ['qa', 'quality assurance', 'test plan', 'quality metrics', 'test strategy'],
    instructions: `# Quality assurance strategy
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/voltagent-qa-expert/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'voltagent-test-automator',
    category: 'voltagent',
    description: 'Build and enhance automated test frameworks, create test scripts, integrate testing into CI/CD pipelines.',
    triggers: ['test automation', 'automate tests', 'test framework', 'ci tests', 'write tests'],
    instructions: `# Build and enhance automated test frameworks, create test scripts, integrate testing into CI/CD pipelines.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/voltagent-test-automator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'voltagent-accessibility-tester',
    category: 'voltagent',
    description: 'Accessibility testing specialist: WCAG compliance verification and assistive-technology support assessment.',
    triggers: ['accessibility', 'a11y', 'wcag', 'screen reader', 'keyboard navigation', 'contrast'],
    instructions: `# Accessibility testing specialist
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/voltagent-accessibility-tester/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'voltagent-ui-ux-tester',
    category: 'voltagent',
    description: 'Exhaustive UI/UX functionality testing driven by documented user flows, with browser or desktop interaction tooling and structured defect reporting.',
    triggers: ['ui testing', 'ux testing', 'test ui', 'user flow test', 'manual test', 'ui defects'],
    instructions: `# Exhaustive UI/UX functionality testing driven by documented user flows, with browser or desktop interaction tooling and structured defect reporting.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/voltagent-ui-ux-tester/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'voltagent-chaos-engineer',
    category: 'voltagent',
    description: 'Design and execute controlled failure experiments, validate system resilience before incidents occur, run game-day exercises to test incident response.',
    triggers: ['chaos', 'resilience', 'failure test', 'game day', 'incident response', 'fault injection'],
    instructions: `# Design and execute controlled failure experiments, validate system resilience before incidents occur, run game-day exercises to test incident response.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/voltagent-chaos-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'voltagent-ponder-auditor',
    category: 'voltagent',
    description: 'Convergent multi-pass codebase, UI, architecture and security audit with 100% surface coverage, adversarial false-positive retraction, user-empathy severity ranking, and a stop rule of zero remaining revisions.',
    triggers: ['deep audit', 'full audit', 'audit codebase', 'ponder', '100% coverage audit', 'multi-pass review'],
    instructions: `# Convergent multi-pass codebase, UI, architecture and security audit with 100% surface coverage, adversarial false-positive retraction, user-empathy severity ranking, and a stop rule of zero remaining revisions.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/voltagent-ponder-auditor/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'webapp-testing',
    category: 'anthropic',
    description: 'Test local web applications with Playwright: verify frontend functionality, debug UI behaviour, capture browser screenshots, view browser logs.',
    triggers: ['test webapp', 'playwright', 'test website', 'browser test', 'screenshot test', 'ui debug'],
    instructions: `# Test local web applications with Playwright
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/anthropic/webapp-testing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'web-artifacts-builder',
    category: 'anthropic',
    description: 'Build single-file web artifacts: self-contained HTML apps and interactive documents with inline assets.',
    triggers: ['web artifact', 'single file html', 'html artifact', 'interactive document'],
    instructions: `# Build single-file web artifacts
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/anthropic/web-artifacts-builder/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'theme-factory',
    category: 'anthropic',
    description: 'Generate cohesive visual themes for web apps: color, typography and spacing systems that stay consistent across every screen.',
    triggers: ['theme', 'color theme', 'visual theme', 'design tokens', 'typography system'],
    instructions: `# Generate cohesive visual themes for web apps
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/anthropic/theme-factory/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'canvas-design',
    category: 'anthropic',
    description: 'Design for the HTML canvas: interactive visual and generative canvas work with code-driven drawing.',
    triggers: ['canvas', 'html canvas', 'canvas design', 'generative canvas', 'interactive visual'],
    instructions: `# Design for the HTML canvas
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/anthropic/canvas-design/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'algorithmic-art',
    category: 'anthropic',
    description: 'Create algorithmic art with p5.js: seeded randomness and interactive parameter exploration. Original generative art, never copies of existing artists\' work.',
    triggers: ['algorithmic art', 'generative art', 'p5.js', 'flow field', 'particle system', 'art with code'],
    instructions: `# Create algorithmic art with p5.js
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/anthropic/algorithmic-art/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'brand-guidelines',
    category: 'anthropic',
    description: 'Apply brand guidelines consistently: use a brand\'s colors, typography, voice and assets exactly as specified, and flag anything that breaks the brand.',
    triggers: ['brand', 'brand guidelines', 'brand colors', 'brand voice', 'style guide'],
    instructions: `# Apply brand guidelines consistently
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/anthropic/brand-guidelines/SKILL.md — read it with view_file before following this skill.`
  },

// ---- 13 already-staged VoltAgent data/AI skills (category 'voltagent') ----
  {
    name: 'ai-engineer',
    category: 'voltagent',
    description: 'Architect, implement and optimize end-to-end AI systems — model selection, training pipelines, production deployment and monitoring.',
    triggers: ['ai system', 'ai engineer', 'model deployment', 'ai architecture', 'inference'],
    instructions: `# AI Engineer Skill
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/ai-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'data-analyst',
    category: 'voltagent',
    description: 'Extract insights from business data, create dashboards and reports, perform statistical analysis to support decision-making.',
    triggers: ['data analysis', 'dashboard', 'report', 'statistics', 'insights', 'analyze data'],
    instructions: `# Data Analyst Skill
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/data-analyst/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'data-engineer',
    category: 'voltagent',
    description: 'Design, build and optimize data pipelines, ETL/ELT processes and data infrastructure.',
    triggers: ['data pipeline', 'etl', 'elt', 'data platform', 'pipeline', 'data infrastructure'],
    instructions: `# Data Engineer Skill
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/data-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'data-scientist',
    category: 'voltagent',
    description: 'Analyze data patterns, build predictive models, extract statistical insights; exploratory analysis, hypothesis testing and ML model development.',
    triggers: ['data science', 'predictive model', 'hypothesis', 'exploratory analysis', 'statistics'],
    instructions: `# Data Scientist Skill
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/data-scientist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'database-optimizer',
    category: 'voltagent',
    description: 'Analyze slow queries, optimize database performance across systems, implement indexing strategies to improve query execution.',
    triggers: ['slow query', 'database optimization', 'index', 'query performance', 'optimize database'],
    instructions: `# Database Optimizer Skill
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/database-optimizer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'llm-architect',
    category: 'voltagent',
    description: 'Design LLM systems for production: fine-tuning or RAG architectures, inference serving infrastructure, multi-model deployments.',
    triggers: ['llm architecture', 'rag', 'fine-tuning', 'llm system', 'inference serving', 'multi-model'],
    instructions: `# LLM Architect Skill
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/llm-architect/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'machine-learning-engineer',
    category: 'voltagent',
    description: 'Deploy, optimize and serve machine learning models at scale in production environments.',
    triggers: ['ml deployment', 'model serving', 'ml engineer', 'deploy model', 'ml production'],
    instructions: `# Machine Learning Engineer Skill
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/machine-learning-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ml-engineer',
    category: 'voltagent',
    description: 'Build production ML systems: model training pipelines, model serving infrastructure, performance optimization, automated retraining.',
    triggers: ['ml system', 'training pipeline', 'model training', 'retraining', 'mlops'],
    instructions: `# ML Engineer Skill
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/ml-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'mlops-engineer',
    category: 'voltagent',
    description: 'Design and implement ML infrastructure: CI/CD for ML models, model versioning, experiment tracking, GPU orchestration, operational monitoring.',
    triggers: ['mlops', 'ml infrastructure', 'experiment tracking', 'model registry', 'ml ci/cd'],
    instructions: `# MLOps Engineer Skill
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/mlops-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'nlp-engineer',
    category: 'voltagent',
    description: 'Build production NLP systems: text processing pipelines, language models, named entity recognition, sentiment analysis, machine translation.',
    triggers: ['nlp', 'text processing', 'sentiment', 'entity recognition', 'translation', 'language model'],
    instructions: `# NLP Engineer Skill
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/nlp-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'postgres-pro',
    category: 'voltagent',
    description: 'Optimize PostgreSQL performance, design high-availability replication, troubleshoot database issues at scale.',
    triggers: ['postgres', 'postgresql', 'pgvector', 'replication', 'postgres tuning', 'database backup'],
    instructions: `# Postgres Pro Skill
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/postgres-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'prompt-engineer',
    category: 'voltagent',
    description: 'Design, optimize, test and evaluate prompts for large language models in production systems.',
    triggers: ['prompt', 'prompt engineering', 'optimize prompt', 'prompt test', 'system prompt'],
    instructions: `# Prompt Engineer Skill
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/prompt-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'reinforcement-learning-engineer',
    category: 'voltagent',
    description: 'Design RL environments, train agents with reward optimization, implement policy gradient methods, deploy decision-making systems.',
    triggers: ['reinforcement learning', 'rl agent', 'reward', 'policy gradient', 'decision-making system'],
    instructions: `# Reinforcement Learning Engineer Skill
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/reinforcement-learning-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ai-testing',
    category: 'agent-skills',
    description: 'AI-powered test generation and validation',
    triggers: ['ai testing', 'testing', 'ai-powered', 'generation', 'validation'],
    instructions: `# AI-powered test generation and validation
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/ai-testing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'airflow',
    category: 'agent-skills',
    description: 'Orchestrate data pipelines with Apache Airflow: DAGs, tasks, dependencies, sensors, and retries.',
    triggers: ['airflow', 'airflow', 'orchestrate', 'pipelines', 'apache', 'tasks', 'dependencies'],
    instructions: `# Orchestrate data pipelines with Apache Airflow: DAGs, tasks, dependencies, sensors, and retries.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/airflow/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ansible',
    category: 'agent-skills',
    description: 'Automate infrastructure with Ansible: playbooks, roles, inventory, modules, and idempotency.',
    triggers: ['ansible', 'ansible', 'automate', 'infrastructure', 'playbooks', 'roles', 'inventory'],
    instructions: `# Automate infrastructure with Ansible: playbooks, roles, inventory, modules, and idempotency.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/ansible/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'apache-spark',
    category: 'agent-skills',
    description: 'Process large-scale data with Apache Spark: DataFrames, SQL, joins, partitioning, and optimization.',
    triggers: ['apache spark', 'apache', 'spark', 'process', 'large-scale', 'dataframes', 'joins'],
    instructions: `# Process large-scale data with Apache Spark: DataFrames, SQL, joins, partitioning, and optimization.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/apache-spark/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'api-security',
    category: 'agent-skills',
    description: 'Secure web APIs: authentication, authorization, rate limiting, input validation, and abuse protection.',
    triggers: ['api security', 'security', 'secure', 'authentication', 'authorization', 'limiting', 'input'],
    instructions: `# Secure web APIs: authentication, authorization, rate limiting, input validation, and abuse protection.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/api-security/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'argocd',
    category: 'agent-skills',
    description: 'Deploy applications on Kubernetes with Argo CD: GitOps, applications, sync policies, health checks, and rollbacks.',
    triggers: ['argocd', 'argocd', 'deploy', 'applications', 'kubernetes', 'gitops', 'policies'],
    instructions: `# Deploy applications on Kubernetes with Argo CD: GitOps, applications, sync policies, health checks, and rollbacks.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/argocd/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'aws-lambda',
    category: 'agent-skills',
    description: 'Builds and deploys serverless functions with AWS Lambda, API Gateway, and SAM/CDK.',
    triggers: ['aws lambda', 'lambda', 'deploys', 'serverless', 'functions', 'gateway'],
    instructions: `# Builds and deploys serverless functions with AWS Lambda, API Gateway, and SAM/CDK.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/aws-lambda/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'browser-automation',
    category: 'agent-skills',
    description: 'Automate browsers with Playwright: selectors, waits, assertions, screenshots, network interception, and CI.',
    triggers: ['browser automation', 'browser', 'automation', 'automate', 'browsers', 'playwright', 'selectors'],
    instructions: `# Automate browsers with Playwright: selectors, waits, assertions, screenshots, network interception, and CI.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/browser-automation/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'bun-runtime',
    category: 'agent-skills',
    description: 'Run JavaScript/TypeScript with Bun: fast installs and builds, hot reload, built-in SQLite, fetch, and WebSocket.',
    triggers: ['bun runtime', 'runtime', 'javascript', 'typescript', 'installs', 'reload', 'built-in'],
    instructions: `# Run JavaScript/TypeScript with Bun: fast installs and builds, hot reload, built-in SQLite, fetch, and WebSocket.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/bun-runtime/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'catalog-photo-mapper',
    category: 'agent-skills',
    description: 'Audits, maps, and synchronizes e-commerce product catalog images across brands, series, and categories with zero cross-brand collisions, 1:1 studio aspect ratios, SQLite/CMS sync, and automated integrity tests.',
    triggers: ['catalog photo mapper', 'catalog', 'photo', 'mapper', 'audits', 'synchronizes', 'e-commerce'],
    instructions: `# Audits, maps, and synchronizes e-commerce product catalog images across brands, series, and categories with zero cross-brand collisions, 1:1 studio aspect ratios, SQLite/CMS sync, and automated integrity tests.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/catalog-photo-mapper/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ci-cd-gitops-iac',
    category: 'agent-skills',
    description: 'Builds secure CI/CD pipelines (GitHub Actions, GitLab CI, Dagger Go SDK, rootless BuildKit/Kaniko), OIDC tokenless cloud auth, OpenTofu/Terraform with Terragrunt, Supply Chain security (SBOM, Cosign, Kyverno), and ArgoCD GitOps with Canary rollouts.',
    triggers: ['ci cd gitops iac', 'gitops', 'secure', 'pipelines', 'github', 'actions', 'gitlab'],
    instructions: `# Builds secure CI/CD pipelines (GitHub Actions, GitLab CI, Dagger Go SDK, rootless BuildKit/Kaniko), OIDC tokenless cloud auth, OpenTofu/Terraform with Terragrunt, Supply Chain security (SBOM, Cosign, Kyverno), and ArgoCD GitOps with Canary rollouts.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/ci-cd-gitops-iac/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'clean-architecture',
    category: 'agent-skills',
    description: 'Structure codebases with clean architecture: layers, dependency rule, use cases, ports and adapters.',
    triggers: ['clean architecture', 'clean', 'architecture', 'structure', 'codebases', 'layers', 'dependency'],
    instructions: `# Structure codebases with clean architecture: layers, dependency rule, use cases, ports and adapters.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/clean-architecture/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'clickhouse',
    category: 'agent-skills',
    description: 'Design and operate ClickHouse for OLAP analytics: columnar tables, engines, aggregations, partitioning, and performance.',
    triggers: ['clickhouse', 'clickhouse', 'design', 'operate', 'analytics', 'columnar', 'tables'],
    instructions: `# Design and operate ClickHouse for OLAP analytics: columnar tables, engines, aggregations, partitioning, and performance.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/clickhouse/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'cloud-native-ai',
    category: 'agent-skills',
    description: 'Run production AI on cloud-native stacks: HA serving, multi-model infrastructure, ML canary deploys, and GPU scheduling.',
    triggers: ['cloud native ai', 'cloud', 'native', 'production', 'cloud-native', 'stacks', 'serving'],
    instructions: `# Run production AI on cloud-native stacks: HA serving, multi-model infrastructure, ML canary deploys, and GPU scheduling.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/cloud-native-ai/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'context-engineering',
    category: 'agent-skills',
    description: 'Curate LLM context windows for quality and cost: system prompts, compaction, just-in-time retrieval, progressive disclosure, and token budgets.',
    triggers: ['context engineering', 'context', 'engineering', 'curate', 'windows', 'quality', 'system'],
    instructions: `# Curate LLM context windows for quality and cost: system prompts, compaction, just-in-time retrieval, progressive disclosure, and token budgets.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/context-engineering/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'data-visualization',
    category: 'agent-skills',
    description: 'Create clear data visualizations with Matplotlib, Plotly, and Altair: chart selection, design, interactivity, and dashboards.',
    triggers: ['data visualization', 'data', 'visualization', 'clear', 'visualizations', 'matplotlib', 'plotly'],
    instructions: `# Create clear data visualizations with Matplotlib, Plotly, and Altair: chart selection, design, interactivity, and dashboards.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/data-visualization/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'dbt',
    category: 'agent-skills',
    description: 'Build analytics engineering workflows with dbt: models, tests, sources, macros, and documentation.',
    triggers: ['dbt', 'analytics', 'engineering', 'workflows', 'models', 'tests', 'sources'],
    instructions: `# Build analytics engineering workflows with dbt: models, tests, sources, macros, and documentation.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/dbt/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'deno-runtime',
    category: 'agent-skills',
    description: 'Build secure TypeScript apps with Deno: least-privilege permissions, web-standard APIs, zero-config tooling, and standalone binaries via deno compile.',
    triggers: ['deno runtime', 'deno', 'runtime', 'secure', 'typescript', 'least-privilege', 'permissions'],
    instructions: `# Build secure TypeScript apps with Deno: least-privilege permissions, web-standard APIs, zero-config tooling, and standalone binaries via deno compile.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/deno-runtime/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'design-spec-md',
    category: 'agent-skills',
    description: 'Write precise Markdown design specs: requirements, tokens, states, a11y, responsive.',
    triggers: ['design spec md', 'design', 'spec', 'write', 'precise', 'markdown', 'specs'],
    instructions: `# Write precise Markdown design specs: requirements, tokens, states, a11y, responsive.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/design-spec-md/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'design-taste-direction',
    category: 'agent-skills',
    description: 'Applies intentional art direction, anti-template visual concepts, curated typographic pairings, and domain-specific color palettes to web interfaces.',
    triggers: ['design taste direction', 'design', 'taste', 'direction', 'applies', 'intentional', 'anti-template'],
    instructions: `# Applies intentional art direction, anti-template visual concepts, curated typographic pairings, and domain-specific color palettes to web interfaces.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/design-taste-direction/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'diagram-as-code',
    category: 'agent-skills',
    description: 'Visualize workflows, architecture and business processes as Mermaid/C4/PlantUML with validation.',
    triggers: ['diagram as code', 'diagram', 'code', 'visualize', 'workflows', 'architecture', 'business'],
    instructions: `# Visualize workflows, architecture and business processes as Mermaid/C4/PlantUML with validation.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/diagram-as-code/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'django',
    category: 'agent-skills',
    description: 'Build secure web applications with Django: models, views, ORM, admin, auth, REST APIs, and deployment.',
    triggers: ['django', 'django', 'secure', 'applications', 'models', 'views', 'admin'],
    instructions: `# Build secure web applications with Django: models, views, ORM, admin, auth, REST APIs, and deployment.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/django/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'docker',
    category: 'agent-skills',
    description: 'Containerize applications with Docker: Dockerfiles, images, networking, volumes, compose, and production hardening.',
    triggers: ['docker', 'docker', 'containerize', 'applications', 'dockerfiles', 'images', 'networking'],
    instructions: `# Containerize applications with Docker: Dockerfiles, images, networking, volumes, compose, and production hardening.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/docker/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'dotnet',
    category: 'agent-skills',
    description: 'Build .NET backends with ASP.NET Core: minimal APIs, EF Core, dependency injection, middleware, and testing.',
    triggers: ['dotnet', 'dotnet', 'backends', 'minimal', 'dependency', 'injection', 'middleware'],
    instructions: `# Build .NET backends with ASP.NET Core: minimal APIs, EF Core, dependency injection, middleware, and testing.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/dotnet/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'elasticsearch',
    category: 'agent-skills',
    description: 'Design and operate Elasticsearch: mappings, indexing, queries, aggregations, and cluster tuning.',
    triggers: ['elasticsearch', 'elasticsearch', 'design', 'operate', 'mappings', 'indexing', 'queries'],
    instructions: `# Design and operate Elasticsearch: mappings, indexing, queries, aggregations, and cluster tuning.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/elasticsearch/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'embeddings',
    category: 'agent-skills',
    description: 'Work with text embeddings: model selection, vectorization, similarity, clustering, and caching for search and retrieval.',
    triggers: ['embeddings', 'embeddings', 'model', 'selection', 'vectorization', 'similarity', 'clustering'],
    instructions: `# Work with text embeddings: model selection, vectorization, similarity, clustering, and caching for search and retrieval.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/embeddings/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'expo-rn',
    category: 'agent-skills',
    description: 'Ship iOS and Android from one codebase with Expo: native features, OTA updates, EAS build, and no native tooling setup.',
    triggers: ['expo rn', 'expo', 'android', 'codebase', 'native', 'features', 'updates'],
    instructions: `# Ship iOS and Android from one codebase with Expo: native features, OTA updates, EAS build, and no native tooling setup.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/expo-rn/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'express',
    category: 'agent-skills',
    description: 'Build Node.js web APIs with Express: routing, middleware, error handling, validation, and production hardening.',
    triggers: ['express', 'express', 'routing', 'middleware', 'error', 'handling', 'validation'],
    instructions: `# Build Node.js web APIs with Express: routing, middleware, error handling, validation, and production hardening.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/express/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'fastapi',
    category: 'agent-skills',
    description: 'Build high-performance Python APIs with FastAPI: routing, Pydantic validation, async, dependency injection, OpenAPI, and testing.',
    triggers: ['fastapi', 'fastapi', 'high-performance', 'python', 'routing', 'pydantic', 'validation'],
    instructions: `# Build high-performance Python APIs with FastAPI: routing, Pydantic validation, async, dependency injection, OpenAPI, and testing.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/fastapi/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'few-shot-learning',
    category: 'agent-skills',
    description: 'Designs and curates few-shot examples to guide LLM behavior, including example selection, formatting, and ordering.',
    triggers: ['few shot learning', 'shot', 'learning', 'designs', 'curates', 'few-shot', 'examples'],
    instructions: `# Designs and curates few-shot examples to guide LLM behavior, including example selection, formatting, and ordering.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/few-shot-learning/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'function-calling',
    category: 'agent-skills',
    description: 'Implement LLM function/tool calling: schemas, multi-call handling, validation, error recovery, and structured execution.',
    triggers: ['function calling', 'function', 'calling', 'implement', 'schemas', 'multi-call', 'handling'],
    instructions: `# Implement LLM function/tool calling: schemas, multi-call handling, validation, error recovery, and structured execution.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/function-calling/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'game-physics',
    category: 'agent-skills',
    description: 'Implement 2D/3D game physics: rigid bodies, collisions, constraints, raycasting, and performance optimization.',
    triggers: ['game physics', 'game', 'physics', 'implement', 'rigid', 'bodies', 'collisions'],
    instructions: `# Implement 2D/3D game physics: rigid bodies, collisions, constraints, raycasting, and performance optimization.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/game-physics/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'git-workflow',
    category: 'agent-skills',
    description: 'Use Git effectively: branching, commits, rebase vs merge, history hygiene, conflict resolution, and collaboration workflows.',
    triggers: ['git workflow', 'workflow', 'effectively', 'branching', 'commits', 'rebase', 'merge'],
    instructions: `# Use Git effectively: branching, commits, rebase vs merge, history hygiene, conflict resolution, and collaboration workflows.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/git-workflow/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'github-actions',
    category: 'agent-skills',
    description: 'Automate CI/CD with GitHub Actions: workflows, jobs, matrices, caching, artifacts, and reusable workflows.',
    triggers: ['github actions', 'github', 'actions', 'automate', 'workflows', 'matrices', 'caching'],
    instructions: `# Automate CI/CD with GitHub Actions: workflows, jobs, matrices, caching, artifacts, and reusable workflows.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/github-actions/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'gitlab-ci',
    category: 'agent-skills',
    description: 'Configures GitLab CI/CD pipelines with stages, jobs, and GitLab Runner.',
    triggers: ['gitlab ci', 'gitlab', 'configures', 'pipelines', 'stages', 'runner'],
    instructions: `# Configures GitLab CI/CD pipelines with stages, jobs, and GitLab Runner.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/gitlab-ci/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'go-rest-api',
    category: 'agent-skills',
    description: 'Build production REST APIs in Go with the standard library or Gin, including routing, middleware, JSON handling, and testing.',
    triggers: ['go rest api', 'rest', 'production', 'standard', 'library', 'including', 'routing'],
    instructions: `# Build production REST APIs in Go with the standard library or Gin, including routing, middleware, JSON handling, and testing.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/go-rest-api/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'grpc',
    category: 'agent-skills',
    description: 'Build high-performance services with gRPC: protobuf schemas, unary/streaming RPCs, interceptors, and error handling.',
    triggers: ['grpc', 'grpc', 'high-performance', 'services', 'protobuf', 'schemas', 'unary'],
    instructions: `# Build high-performance services with gRPC: protobuf schemas, unary/streaming RPCs, interceptors, and error handling.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/grpc/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'istio',
    category: 'agent-skills',
    description: 'Operate a service mesh with Istio: sidecars, traffic routing, mTLS, observability, and resiliency.',
    triggers: ['istio', 'istio', 'operate', 'service', 'sidecars', 'traffic', 'routing'],
    instructions: `# Operate a service mesh with Istio: sidecars, traffic routing, mTLS, observability, and resiliency.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/istio/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'jenkins',
    category: 'agent-skills',
    description: 'Operate Jenkins CI/CD: pipelines as code, agents, shared libraries, credentials, and plugins.',
    triggers: ['jenkins', 'jenkins', 'operate', 'pipelines', 'agents', 'shared', 'libraries'],
    instructions: `# Operate Jenkins CI/CD: pipelines as code, agents, shared libraries, credentials, and plugins.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/jenkins/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'jest',
    category: 'agent-skills',
    description: 'Write reliable JavaScript tests with Jest: unit tests, mocking, snapshots, coverage, and CI integration.',
    triggers: ['jest', 'jest', 'write', 'reliable', 'javascript', 'tests', 'mocking'],
    instructions: `# Write reliable JavaScript tests with Jest: unit tests, mocking, snapshots, coverage, and CI integration.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/jest/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'kafka',
    category: 'agent-skills',
    description: 'Design and operate Kafka event streaming: topics, producers, consumers, consumer groups, partitioning, and exactly-once.',
    triggers: ['kafka', 'kafka', 'design', 'operate', 'event', 'streaming', 'topics'],
    instructions: `# Design and operate Kafka event streaming: topics, producers, consumers, consumer groups, partitioning, and exactly-once.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/kafka/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'kotlin-android',
    category: 'agent-skills',
    description: 'Build Android apps with Kotlin: Compose UI, coroutines, architecture components, and Gradle.',
    triggers: ['kotlin android', 'kotlin', 'android', 'compose', 'coroutines', 'architecture', 'components'],
    instructions: `# Build Android apps with Kotlin: Compose UI, coroutines, architecture components, and Gradle.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/kotlin-android/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'kubernetes',
    category: 'agent-skills',
    description: 'Deploy and operate applications on Kubernetes: workloads, services, config, scaling, and GitOps.',
    triggers: ['kubernetes', 'kubernetes', 'deploy', 'operate', 'applications', 'workloads', 'services'],
    instructions: `# Deploy and operate applications on Kubernetes: workloads, services, config, scaling, and GitOps.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/kubernetes/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'landing-page-pro',
    category: 'agent-skills',
    description: 'Design high-converting landing pages end to end: batched intake, page structure, layout choice, conversion copywriting, SEO/AEO, plus a strict visual token system for type, spacing, radius, motion and states.',
    triggers: ['landing page pro', 'landing', 'page', 'design', 'high-converting', 'pages', 'batched'],
    instructions: `# Design high-converting landing pages end to end: batched intake, page structure, layout choice, conversion copywriting, SEO/AEO, plus a strict visual token system for type, spacing, radius, motion and states.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/landing-page-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'laravel',
    category: 'agent-skills',
    description: 'Build PHP web applications with Laravel: routing, Eloquent ORM, Blade, migrations, validation, and deployment.',
    triggers: ['laravel', 'laravel', 'applications', 'routing', 'eloquent', 'blade', 'migrations'],
    instructions: `# Build PHP web applications with Laravel: routing, Eloquent ORM, Blade, migrations, validation, and deployment.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/laravel/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'llm-evals',
    category: 'agent-skills',
    description: 'Build evaluation suites for LLM applications: golden datasets, metrics, LLM-as-judge, regression gates, and CI integration.',
    triggers: ['llm evals', 'evals', 'evaluation', 'suites', 'applications', 'golden', 'datasets'],
    instructions: `# Build evaluation suites for LLM applications: golden datasets, metrics, LLM-as-judge, regression gates, and CI integration.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/llm-evals/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'llm-guardrails',
    category: 'agent-skills',
    description: 'Add safety guardrails to LLM apps: prompt injection defense, content filtering, PII protection, policy enforcement, and red-teaming.',
    triggers: ['llm guardrails', 'guardrails', 'safety', 'prompt', 'injection', 'defense', 'content'],
    instructions: `# Add safety guardrails to LLM apps: prompt injection defense, content filtering, PII protection, policy enforcement, and red-teaming.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/llm-guardrails/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'loki',
    category: 'agent-skills',
    description: 'Operate log aggregation with Grafana Loki: agents, labels, queries (LogQL), retention, and dashboards.',
    triggers: ['loki', 'loki', 'operate', 'aggregation', 'grafana', 'agents', 'labels'],
    instructions: `# Operate log aggregation with Grafana Loki: agents, labels, queries (LogQL), retention, and dashboards.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/loki/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'mlops',
    category: 'agent-skills',
    description: 'Operate machine learning in production: experiment tracking, pipelines, model registry, serving, monitoring, and CI/CD for ML.',
    triggers: ['mlops', 'mlops', 'operate', 'machine', 'learning', 'production', 'experiment'],
    instructions: `# Operate machine learning in production: experiment tracking, pipelines, model registry, serving, monitoring, and CI/CD for ML.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/mlops/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'modern-css',
    category: 'agent-skills',
    description: 'Use modern CSS: layout (grid/flex), custom properties, container queries, cascade layers, and responsive design.',
    triggers: ['modern css', 'modern', 'layout', 'custom', 'properties', 'container', 'queries'],
    instructions: `# Use modern CSS: layout (grid/flex), custom properties, container queries, cascade layers, and responsive design.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/modern-css/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'mongodb',
    category: 'agent-skills',
    description: 'Design and operate MongoDB: document modeling, queries, indexes, aggregation, replication, and sharding.',
    triggers: ['mongodb', 'mongodb', 'design', 'operate', 'document', 'modeling', 'queries'],
    instructions: `# Design and operate MongoDB: document modeling, queries, indexes, aggregation, replication, and sharding.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/mongodb/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'mysql',
    category: 'agent-skills',
    description: 'Design and operate MySQL: schema, InnoDB tuning, indexing, transactions, replication, and query optimization.',
    triggers: ['mysql', 'mysql', 'design', 'operate', 'schema', 'innodb', 'tuning'],
    instructions: `# Design and operate MySQL: schema, InnoDB tuning, indexing, transactions, replication, and query optimization.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/mysql/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'nestjs',
    category: 'agent-skills',
    description: 'Build Node.js server-side applications with NestJS: modules, dependency injection, decorators, and API layers.',
    triggers: ['nestjs', 'nestjs', 'server-side', 'applications', 'modules', 'dependency', 'injection'],
    instructions: `# Build Node.js server-side applications with NestJS: modules, dependency injection, decorators, and API layers.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/nestjs/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'nextjs',
    category: 'agent-skills',
    description: 'Build full-stack React applications with Next.js App Router, Server Components, API routes, middleware, and deployment.',
    triggers: ['nextjs', 'nextjs', 'full-stack', 'react', 'applications', 'router', 'server'],
    instructions: `# Build full-stack React applications with Next.js App Router, Server Components, API routes, middleware, and deployment.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/nextjs/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'nginx',
    category: 'agent-skills',
    description: 'Configure and operate Nginx: reverse proxy, load balancing, TLS, caching, and security headers.',
    triggers: ['nginx', 'nginx', 'configure', 'operate', 'reverse', 'proxy', 'balancing'],
    instructions: `# Configure and operate Nginx: reverse proxy, load balancing, TLS, caching, and security headers.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/nginx/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'no-slop-writing',
    category: 'agent-skills',
    description: 'Eliminates AI slop, corporate buzzwords, filler transitions, and ungrounded claims from technical documents, PRDs, and agent outputs.',
    triggers: ['no slop writing', 'slop', 'writing', 'eliminates', 'corporate', 'buzzwords', 'filler'],
    instructions: `# Eliminates AI slop, corporate buzzwords, filler transitions, and ungrounded claims from technical documents, PRDs, and agent outputs.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/no-slop-writing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'oauth2-jwt',
    category: 'agent-skills',
    description: 'Implements OAuth 2.0 authentication and JWT-based authorization with refresh tokens.',
    triggers: ['oauth2 jwt', 'oauth2', 'implements', 'oauth', 'authentication', 'jwt-based', 'authorization'],
    instructions: `# Implements OAuth 2.0 authentication and JWT-based authorization with refresh tokens.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/oauth2-jwt/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'owasp-web-security',
    category: 'agent-skills',
    description: 'Harden web applications against the OWASP Top 10: injection, XSS, auth flaws, CSRF, SSRF, and insecure dependencies.',
    triggers: ['owasp web security', 'owasp', 'security', 'harden', 'applications', 'against', 'injection'],
    instructions: `# Harden web applications against the OWASP Top 10: injection, XSS, auth flaws, CSRF, SSRF, and insecure dependencies.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/owasp-web-security/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pandas',
    category: 'agent-skills',
    description: 'Analyze and transform tabular data with pandas: dataframes, cleaning, aggregation, joins, and time series.',
    triggers: ['pandas', 'pandas', 'analyze', 'transform', 'tabular', 'dataframes', 'cleaning'],
    instructions: `# Analyze and transform tabular data with pandas: dataframes, cleaning, aggregation, joins, and time series.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/pandas/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'platform-engineering',
    category: 'agent-skills',
    description: 'Platform engineering with Backstage/Port',
    triggers: ['platform engineering', 'platform', 'engineering', 'backstage'],
    instructions: `# Platform engineering with Backstage/Port
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/platform-engineering/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'prisma-orm',
    category: 'agent-skills',
    description: 'Models databases and writes type-safe queries with Prisma ORM.',
    triggers: ['prisma orm', 'prisma', 'models', 'databases', 'writes', 'type-safe', 'queries'],
    instructions: `# Models databases and writes type-safe queries with Prisma ORM.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/prisma-orm/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'prometheus-grafana',
    category: 'agent-skills',
    description: 'Set up monitoring with Prometheus and Grafana: metrics, exporters, alerting rules, dashboards, and SLO tracking.',
    triggers: ['prometheus grafana', 'prometheus', 'grafana', 'monitoring', 'metrics', 'exporters', 'alerting'],
    instructions: `# Set up monitoring with Prometheus and Grafana: metrics, exporters, alerting rules, dashboards, and SLO tracking.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/prometheus-grafana/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'prompt-caching',
    category: 'agent-skills',
    description: 'Optimize LLM cost and latency with prompt caching: cacheable prefixes, cache-control headers, context layout, and cache-aware prompting.',
    triggers: ['prompt caching', 'prompt', 'caching', 'optimize', 'latency', 'cacheable', 'prefixes'],
    instructions: `# Optimize LLM cost and latency with prompt caching: cacheable prefixes, cache-control headers, context layout, and cache-aware prompting.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/prompt-caching/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pytest',
    category: 'agent-skills',
    description: 'Write reliable Python tests with pytest: fixtures, parametrize, mocking, async tests, and CI integration.',
    triggers: ['pytest', 'pytest', 'write', 'reliable', 'python', 'tests', 'fixtures'],
    instructions: `# Write reliable Python tests with pytest: fixtures, parametrize, mocking, async tests, and CI integration.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/pytest/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'rag-pipeline',
    category: 'agent-skills',
    description: 'Build retrieval-augmented generation pipelines: chunking, embeddings, vector search, hybrid retrieval, and citation.',
    triggers: ['rag pipeline', 'pipeline', 'retrieval-augmented', 'generation', 'pipelines', 'chunking', 'embeddings'],
    instructions: `# Build retrieval-augmented generation pipelines: chunking, embeddings, vector search, hybrid retrieval, and citation.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/rag-pipeline/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'react-19',
    category: 'agent-skills',
    description: 'Build modern user interfaces with React 19, including Server Components, Actions, hooks, and the new compiler.',
    triggers: ['react 19', 'react', 'modern', 'interfaces', 'including', 'server', 'components'],
    instructions: `# Build modern user interfaces with React 19, including Server Components, Actions, hooks, and the new compiler.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/react-19/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'redis',
    category: 'agent-skills',
    description: 'Use Redis for caching, sessions, queues, rate limiting, and pub/sub: data structures, persistence, eviction, and clustering.',
    triggers: ['redis', 'redis', 'caching', 'sessions', 'queues', 'limiting', 'structures'],
    instructions: `# Use Redis for caching, sessions, queues, rate limiting, and pub/sub: data structures, persistence, eviction, and clustering.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/redis/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'rest-api-design',
    category: 'agent-skills',
    description: 'Design consistent REST APIs: resource modeling, status codes, pagination, versioning, error contracts, and documentation.',
    triggers: ['rest api design', 'rest', 'design', 'consistent', 'resource', 'modeling', 'status'],
    instructions: `# Design consistent REST APIs: resource modeling, status codes, pagination, versioning, error contracts, and documentation.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/rest-api-design/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'serverless-ai',
    category: 'agent-skills',
    description: 'Serverless AI inference (Cloudflare Workers, Lambda)',
    triggers: ['serverless ai', 'serverless', 'inference', 'cloudflare', 'workers', 'lambda'],
    instructions: `# Serverless AI inference (Cloudflare Workers, Lambda)
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/serverless-ai/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'spring-boot',
    category: 'agent-skills',
    description: 'Build production Java/Kotlin backends with Spring Boot: REST controllers, dependency injection, data access, security, and testing.',
    triggers: ['spring boot', 'spring', 'boot', 'production', 'kotlin', 'backends', 'controllers'],
    instructions: `# Build production Java/Kotlin backends with Spring Boot: REST controllers, dependency injection, data access, security, and testing.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/spring-boot/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'sql-querying',
    category: 'agent-skills',
    description: 'Write correct and efficient SQL: joins, aggregations, window functions, CTEs, and query optimization.',
    triggers: ['sql querying', 'querying', 'write', 'correct', 'efficient', 'joins', 'aggregations'],
    instructions: `# Write correct and efficient SQL: joins, aggregations, window functions, CTEs, and query optimization.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/sql-querying/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'sqlite',
    category: 'agent-skills',
    description: 'Use SQLite for embedded relational storage: schema, WAL mode, transactions, indexing, and performance.',
    triggers: ['sqlite', 'sqlite', 'embedded', 'relational', 'storage', 'schema', 'transactions'],
    instructions: `# Use SQLite for embedded relational storage: schema, WAL mode, transactions, indexing, and performance.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/sqlite/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'sre-slos',
    category: 'agent-skills',
    description: 'Define reliability with SRE practices: SLIs, SLOs, error budgets, and data-driven deploy decisions.',
    triggers: ['sre slos', 'slos', 'define', 'reliability', 'practices', 'error', 'budgets'],
    instructions: `# Define reliability with SRE practices: SLIs, SLOs, error budgets, and data-driven deploy decisions.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/sre-slos/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'structured-output',
    category: 'agent-skills',
    description: 'Force LLMs to emit valid, schema-constrained structured output: JSON modes, function calling, JSON Schema validation, and error recovery.',
    triggers: ['structured output', 'structured', 'output', 'force', 'valid', 'schema-constrained', 'modes'],
    instructions: `# Force LLMs to emit valid, schema-constrained structured output: JSON modes, function calling, JSON Schema validation, and error recovery.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/structured-output/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'svelte',
    category: 'agent-skills',
    description: 'Build reactive UIs with Svelte 5: runes, stores, components, and transitions.',
    triggers: ['svelte', 'svelte', 'reactive', 'runes', 'stores', 'components', 'transitions'],
    instructions: `# Build reactive UIs with Svelte 5: runes, stores, components, and transitions.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/svelte/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'system-design',
    category: 'agent-skills',
    description: 'Design scalable systems: requirements, architecture, data models, trade-offs, and scaling strategies.',
    triggers: ['system design', 'system', 'design', 'scalable', 'systems', 'requirements', 'architecture'],
    instructions: `# Design scalable systems: requirements, architecture, data models, trade-offs, and scaling strategies.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/system-design/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'tailwind-v4',
    category: 'agent-skills',
    description: 'Style with Tailwind CSS v4: smaller config, container queries, 3D transforms, and the v3 upgrade path.',
    triggers: ['tailwind v4', 'tailwind', 'style', 'smaller', 'config', 'container', 'queries'],
    instructions: `# Style with Tailwind CSS v4: smaller config, container queries, 3D transforms, and the v3 upgrade path.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/tailwind-v4/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'typescript',
    category: 'agent-skills',
    description: 'Apply TypeScript for type-safe JavaScript: type design, generics, utility types, strict mode, and integration with modern tooling.',
    triggers: ['typescript', 'typescript', 'apply', 'type-safe', 'javascript', 'design', 'generics'],
    instructions: `# Apply TypeScript for type-safe JavaScript: type design, generics, utility types, strict mode, and integration with modern tooling.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/typescript/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ui-polish-audit',
    category: 'agent-skills',
    description: 'Audits and refines existing UI layouts for optical alignment, baseline consistency, visual hierarchy, tabular numbers, and micro-interaction polish.',
    triggers: ['ui polish audit', 'polish', 'audit', 'audits', 'refines', 'existing', 'layouts'],
    instructions: `# Audits and refines existing UI layouts for optical alignment, baseline consistency, visual hierarchy, tabular numbers, and micro-interaction polish.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/ui-polish-audit/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'vector-databases',
    category: 'agent-skills',
    description: 'Design and operate vector databases for semantic search and RAG: embeddings, indexes (HNSW), filtering, hybrid search, and scaling.',
    triggers: ['vector databases', 'vector', 'databases', 'design', 'operate', 'semantic', 'search'],
    instructions: `# Design and operate vector databases for semantic search and RAG: embeddings, indexes (HNSW), filtering, hybrid search, and scaling.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/vector-databases/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'vibe-seo-audit',
    category: 'agent-skills',
    description: 'Audits and fixes SEO, SSR/prerendering, meta tags, Open Graph preview cards, sitemap.xml, robots.txt, PageSpeed/LCP performance, and curated GitHub/MCP/Cursor integrations for vibe-coded websites and SPAs.',
    triggers: ['vibe seo audit', 'vibe', 'audit', 'audits', 'fixes', 'prerendering', 'graph'],
    instructions: `# Audits and fixes SEO, SSR/prerendering, meta tags, Open Graph preview cards, sitemap.xml, robots.txt, PageSpeed/LCP performance, and curated GitHub/MCP/Cursor integrations for vibe-coded websites and SPAs.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/vibe-seo-audit/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'vibe-shop-normalizer',
    category: 'agent-skills',
    description: 'Normalizes messy vibe-coded e-commerce HTML/CSS/JS storefronts into clean, light-themed, responsive Zero-CLS production sites with verified catalog imagery and passing DOM tests.',
    triggers: ['vibe shop normalizer', 'vibe', 'shop', 'normalizer', 'normalizes', 'messy', 'vibe-coded'],
    instructions: `# Normalizes messy vibe-coded e-commerce HTML/CSS/JS storefronts into clean, light-themed, responsive Zero-CLS production sites with verified catalog imagery and passing DOM tests.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/vibe-shop-normalizer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'vue',
    category: 'agent-skills',
    description: 'Build reactive user interfaces with Vue 3: Composition API, reactivity, components, state, and tooling.',
    triggers: ['vue', 'reactive', 'interfaces', 'composition', 'reactivity', 'components', 'state'],
    instructions: `# Build reactive user interfaces with Vue 3: Composition API, reactivity, components, state, and tooling.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/vue/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'websockets',
    category: 'agent-skills',
    description: 'Build real-time features with WebSockets: connection lifecycle, protocols, backpressure, scaling, and reconnection.',
    triggers: ['websockets', 'websockets', 'real-time', 'features', 'connection', 'lifecycle', 'protocols'],
    instructions: `# Build real-time features with WebSockets: connection lifecycle, protocols, backpressure, scaling, and reconnection.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/agent-skills/websockets/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ab-test-setup',
    category: 'aitmpl',
    description: 'When the user wants to plan, design, or implement an A/B test or experiment.',
    triggers: ['ab test setup', 'test', 'setup', 'design', 'implement', 'experiment'],
    instructions: `# When the user wants to plan, design, or implement an A/B test or experiment.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/ab-test-setup/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'agent-development',
    category: 'aitmpl',
    description: 'This skill should be used when the user asks to \'create an agent\', \'add an agent\', \'write a subagent\', \'agent frontmatter\', \'when to use description\', \'agent examples\', \'agent tools\', \'agent colors\', \'autonomous agent\', or needs guidance on agent structure, system prompts, triggering conditions, or agent development best practices for Claude Code plugins.',
    triggers: ['agent development', 'agent', 'development', 'write', 'subagent', 'frontmatter', 'description'],
    instructions: `# This skill should be used when the user asks to 'create an agent', 'add an agent', 'write a subagent', 'agent frontmatter', 'when to use description', 'agent examples', 'agent tools', 'agent colors', 'autonomous agent', or needs guidance on agent structure, system prompts, triggering conditions, or agent development best practices for Claude Code plugins.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/agent-development/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'agent-evaluation',
    category: 'aitmpl',
    description: 'Testing and benchmarking LLM agents including behavioral testing, capability assessment, reliability metrics, and production monitoring—where even top agents achieve less than 50% on real-world benchmarks Use when: agent testing, agent evaluation, benchmark agents, agent reliability, test agent.',
    triggers: ['agent evaluation', 'agent', 'evaluation', 'testing', 'benchmarking', 'agents', 'including'],
    instructions: `# Testing and benchmarking LLM agents including behavioral testing, capability assessment, reliability metrics, and production monitoring—where even top agents achieve less than 50% on real-world benchmarks Use when: agent testing, agent evaluation, benchmark agents, agent reliability, test agent.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/agent-evaluation/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'agile-product-owner',
    category: 'aitmpl',
    description: 'Agile product ownership toolkit for Senior Product Owner including INVEST-compliant user story generation, sprint planning, backlog management, and velocity tracking.',
    triggers: ['agile product owner', 'agile', 'product', 'owner', 'ownership', 'toolkit', 'senior'],
    instructions: `# Agile product ownership toolkit for Senior Product Owner including INVEST-compliant user story generation, sprint planning, backlog management, and velocity tracking.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/agile-product-owner/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ai-agents-architect',
    category: 'aitmpl',
    description: 'Expert in designing and building autonomous AI agents.',
    triggers: ['ai agents architect', 'agents', 'architect', 'expert', 'designing', 'building', 'autonomous'],
    instructions: `# Expert in designing and building autonomous AI agents.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/ai-agents-architect/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'analytics-tracking',
    category: 'aitmpl',
    description: 'When the user wants to set up, improve, or audit analytics tracking and measurement.',
    triggers: ['analytics tracking', 'analytics', 'tracking', 'improve', 'audit', 'measurement'],
    instructions: `# When the user wants to set up, improve, or audit analytics tracking and measurement.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/analytics-tracking/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'android-cicd',
    category: 'aitmpl',
    description: 'Automated Android CI/CD pipeline to Google Play — supports TWA, React Native, Flutter, and native Android.',
    triggers: ['android cicd', 'android', 'cicd', 'automated', 'pipeline', 'google', 'supports'],
    instructions: `# Automated Android CI/CD pipeline to Google Play — supports TWA, React Native, Flutter, and native Android.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/android-cicd/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'angular',
    category: 'aitmpl',
    description: 'Modern Angular (v20+) expert with deep knowledge of Signals, Standalone Components, Zoneless applications, SSR/Hydration, and reactive patterns.',
    triggers: ['angular', 'angular', 'modern', 'expert', 'knowledge', 'signals', 'standalone'],
    instructions: `# Modern Angular (v20+) expert with deep knowledge of Signals, Standalone Components, Zoneless applications, SSR/Hydration, and reactive patterns.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/angular/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'api-design-principles',
    category: 'aitmpl',
    description: 'Master REST and GraphQL API design principles to build intuitive, scalable, and maintainable APIs that delight developers and stand the test of time.',
    triggers: ['api design principles', 'design', 'principles', 'master', 'graphql', 'intuitive', 'scalable'],
    instructions: `# Master REST and GraphQL API design principles to build intuitive, scalable, and maintainable APIs that delight developers and stand the test of time.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/api-design-principles/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'api-documentation-generator',
    category: 'aitmpl',
    description: 'Generate comprehensive, developer-friendly API documentation from code, including endpoints, parameters, examples, and best practices',
    triggers: ['api documentation generator', 'documentation', 'generator', 'generate', 'comprehensive', 'developer-friendly', 'including'],
    instructions: `# Generate comprehensive, developer-friendly API documentation from code, including endpoints, parameters, examples, and best practices
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/api-documentation-generator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'api-integration-specialist',
    category: 'aitmpl',
    description: 'Expert in integrating third-party APIs with proper authentication, error handling, rate limiting, and retry logic.',
    triggers: ['api integration specialist', 'integration', 'specialist', 'expert', 'integrating', 'third-party', 'proper'],
    instructions: `# Expert in integrating third-party APIs with proper authentication, error handling, rate limiting, and retry logic.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/api-integration-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'api-security-testing',
    category: 'aitmpl',
    description: 'API security testing workflow for REST and GraphQL APIs covering authentication, authorization, rate limiting, input validation, and security best practices.',
    triggers: ['api security testing', 'security', 'testing', 'workflow', 'graphql', 'covering', 'authentication'],
    instructions: `# API security testing workflow for REST and GraphQL APIs covering authentication, authorization, rate limiting, input validation, and security best practices.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/api-security-testing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'architecture-decision-records',
    category: 'aitmpl',
    description: 'Comprehensive patterns for creating, maintaining, and managing Architecture Decision Records (ADRs) that capture the context and rationale behind significant technical decisions.',
    triggers: ['architecture decision records', 'architecture', 'decision', 'records', 'comprehensive', 'patterns', 'creating'],
    instructions: `# Comprehensive patterns for creating, maintaining, and managing Architecture Decision Records (ADRs) that capture the context and rationale behind significant technical decisions.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/architecture-decision-records/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'astro',
    category: 'aitmpl',
    description: 'Build content-focused websites with Astro — zero JS by default, islands architecture, multi-framework components, and Markdown/MDX support.',
    triggers: ['astro', 'astro', 'content-focused', 'websites', 'default', 'islands', 'architecture'],
    instructions: `# Build content-focused websites with Astro — zero JS by default, islands architecture, multi-framework components, and Markdown/MDX support.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/astro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'async-python-patterns',
    category: 'aitmpl',
    description: 'Comprehensive guidance for implementing asynchronous Python applications using asyncio, concurrent programming patterns, and async/await for building high-performance, non-blocking systems.',
    triggers: ['async python patterns', 'async', 'python', 'patterns', 'comprehensive', 'guidance', 'implementing'],
    instructions: `# Comprehensive guidance for implementing asynchronous Python applications using asyncio, concurrent programming patterns, and async/await for building high-performance, non-blocking systems.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/async-python-patterns/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'aws-serverless',
    category: 'aitmpl',
    description: 'Specialized skill for building production-ready serverless applications on AWS.',
    triggers: ['aws serverless', 'serverless', 'specialized', 'building', 'production-ready', 'applications'],
    instructions: `# Specialized skill for building production-ready serverless applications on AWS.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/aws-serverless/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'bash-pro',
    category: 'aitmpl',
    description: 'Master of defensive Bash scripting for production automation, CI/CD',
    triggers: ['bash pro', 'bash', 'master', 'defensive', 'scripting', 'production', 'automation'],
    instructions: `# Master of defensive Bash scripting for production automation, CI/CD
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/bash-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'broken-authentication',
    category: 'aitmpl',
    description: 'This skill should be used when the user asks to \'test for broken authentication vulnerabilities\', \'assess session management security\', \'perform credential stuffing tests\', \'evaluate password policies\', \'test for session fixation\', or \'identify authentication bypass flaws\'.',
    triggers: ['broken authentication', 'broken', 'authentication', 'vulnerabilities', 'assess', 'session', 'management'],
    instructions: `# This skill should be used when the user asks to 'test for broken authentication vulnerabilities', 'assess session management security', 'perform credential stuffing tests', 'evaluate password policies', 'test for session fixation', or 'identify authentication bypass flaws'.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/broken-authentication/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'building-blog',
    category: 'aitmpl',
    description: 'Use when adding a blog to a Next.js + Sanity site, building a blog section from scratch, integrating Sanity CMS for editorial content, or setting up an SEO-optimized article surface.',
    triggers: ['building blog', 'building', 'blog', 'adding', 'sanity', 'section', 'scratch'],
    instructions: `# Use when adding a blog to a Next.js + Sanity site, building a blog section from scratch, integrating Sanity CMS for editorial content, or setting up an SEO-optimized article surface.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/building-blog/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'bullmq-specialist',
    category: 'aitmpl',
    description: 'BullMQ expert for Redis-backed job queues, background processing, and reliable async execution in Node.js/TypeScript applications.',
    triggers: ['bullmq specialist', 'bullmq', 'specialist', 'expert', 'redis-backed', 'queues', 'background'],
    instructions: `# BullMQ expert for Redis-backed job queues, background processing, and reliable async execution in Node.js/TypeScript applications.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/bullmq-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'c-pro',
    category: 'aitmpl',
    description: 'Write efficient C code with proper memory management, pointer',
    triggers: ['c pro', 'write', 'efficient', 'proper', 'memory', 'management', 'pointer'],
    instructions: `# Write efficient C code with proper memory management, pointer
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/c-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'changelog-generator',
    category: 'aitmpl',
    description: 'Automatically creates user-facing changelogs from git commits by analyzing commit history, categorizing changes, and transforming technical commits into clear, customer-friendly release notes.',
    triggers: ['changelog generator', 'changelog', 'generator', 'automatically', 'user-facing', 'changelogs', 'commits'],
    instructions: `# Automatically creates user-facing changelogs from git commits by analyzing commit history, categorizing changes, and transforming technical commits into clear, customer-friendly release notes.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/changelog-generator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'chrome-extension-developer',
    category: 'aitmpl',
    description: 'Expert in building Chrome Extensions using Manifest V3.',
    triggers: ['chrome extension developer', 'chrome', 'extension', 'developer', 'expert', 'building', 'extensions'],
    instructions: `# Expert in building Chrome Extensions using Manifest V3.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/chrome-extension-developer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'clean-code',
    category: 'aitmpl',
    description: 'Pragmatic coding standards - concise, direct, no over-engineering, no unnecessary comments',
    triggers: ['clean code', 'clean', 'code', 'pragmatic', 'standards', 'concise', 'direct'],
    instructions: `# Pragmatic coding standards - concise, direct, no over-engineering, no unnecessary comments
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/clean-code/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'code-simplifier',
    category: 'aitmpl',
    description: 'Simplifies and refines code for clarity, consistency, and maintainability while preserving all functionality.',
    triggers: ['code simplifier', 'code', 'simplifier', 'simplifies', 'refines', 'clarity', 'consistency'],
    instructions: `# Simplifies and refines code for clarity, consistency, and maintainability while preserving all functionality.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/code-simplifier/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'conversation-memory',
    category: 'aitmpl',
    description: 'Persistent memory systems for LLM conversations including short-term, long-term, and entity-based memory Use when: conversation memory, remember, memory persistence, long-term memory, chat history.',
    triggers: ['conversation memory', 'conversation', 'memory', 'persistent', 'systems', 'conversations', 'including'],
    instructions: `# Persistent memory systems for LLM conversations including short-term, long-term, and entity-based memory Use when: conversation memory, remember, memory persistence, long-term memory, chat history.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/conversation-memory/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'core-web-vitals',
    category: 'aitmpl',
    description: 'Optimize Core Web Vitals (LCP, INP, CLS) for better page experience and search ranking.',
    triggers: ['core web vitals', 'core', 'vitals', 'optimize', 'better', 'experience', 'search'],
    instructions: `# Optimize Core Web Vitals (LCP, INP, CLS) for better page experience and search ranking.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/core-web-vitals/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'cross-site-scripting-and-html-injection-testing',
    category: 'aitmpl',
    description: 'This skill should be used when the user asks to \'test for XSS vulnerabilities\', \'perform cross-site scripting attacks\', \'identify HTML injection flaws\', \'exploit client-side injection vulnerabilities\', \'steal cookies via XSS\', or \'bypass content security policies\'.',
    triggers: ['cross site scripting and html injection testing', 'cross', 'site', 'scripting', 'html', 'injection', 'testing'],
    instructions: `# This skill should be used when the user asks to 'test for XSS vulnerabilities', 'perform cross-site scripting attacks', 'identify HTML injection flaws', 'exploit client-side injection vulnerabilities', 'steal cookies via XSS', or 'bypass content security policies'.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/cross-site-scripting-and-html-injection-testing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'csharp-pro',
    category: 'aitmpl',
    description: 'Write modern C# code with advanced features like records, pattern matching, and async/await.',
    triggers: ['csharp pro', 'csharp', 'write', 'modern', 'advanced', 'features', 'records'],
    instructions: `# Write modern C# code with advanced features like records, pattern matching, and async/await.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/csharp-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'dask',
    category: 'aitmpl',
    description: 'Parallel/distributed computing. Scale pandas/NumPy beyond memory, parallel DataFrames/Arrays, multi-file processing, task graphs, for larger-than-RAM datasets and parallel workflows.',
    triggers: ['dask', 'dask', 'parallel', 'distributed', 'computing', 'scale', 'pandas'],
    instructions: `# Parallel/distributed computing. Scale pandas/NumPy beyond memory, parallel DataFrames/Arrays, multi-file processing, task graphs, for larger-than-RAM datasets and parallel workflows.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/dask/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'database-design',
    category: 'aitmpl',
    description: 'Database design principles and decision-making.',
    triggers: ['database design', 'database', 'design', 'principles', 'decision-making'],
    instructions: `# Database design principles and decision-making.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/database-design/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'database-migration',
    category: 'aitmpl',
    description: 'Master database schema and data migrations across ORMs (Sequelize, TypeORM, Prisma), including rollback strategies and zero-downtime deployments.',
    triggers: ['database migration', 'database', 'migration', 'master', 'schema', 'migrations', 'across'],
    instructions: `# Master database schema and data migrations across ORMs (Sequelize, TypeORM, Prisma), including rollback strategies and zero-downtime deployments.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/database-migration/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'dependency-updater',
    category: 'aitmpl',
    description: 'Smart dependency management for any language.',
    triggers: ['dependency updater', 'dependency', 'updater', 'smart', 'management', 'language'],
    instructions: `# Smart dependency management for any language.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/dependency-updater/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'design-system-starter',
    category: 'aitmpl',
    description: 'Create and evolve design systems with design tokens, component architecture, accessibility guidelines, and documentation templates.',
    triggers: ['design system starter', 'design', 'system', 'starter', 'evolve', 'systems', 'tokens'],
    instructions: `# Create and evolve design systems with design tokens, component architecture, accessibility guidelines, and documentation templates.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/design-system-starter/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'devops-iac-engineer',
    category: 'aitmpl',
    description: 'Implements infrastructure as code using Terraform, Kubernetes, and cloud platforms.',
    triggers: ['devops iac engineer', 'devops', 'engineer', 'implements', 'infrastructure', 'terraform', 'kubernetes'],
    instructions: `# Implements infrastructure as code using Terraform, Kubernetes, and cloud platforms.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/devops-iac-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'domain-driven-design',
    category: 'aitmpl',
    description: 'Plan and route Domain-Driven Design work from strategic modeling to tactical implementation and evented architecture patterns.',
    triggers: ['domain driven design', 'domain', 'driven', 'design', 'route', 'domain-driven', 'strategic'],
    instructions: `# Plan and route Domain-Driven Design work from strategic modeling to tactical implementation and evented architecture patterns.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/domain-driven-design/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'dotnet-backend',
    category: 'aitmpl',
    description: 'Build ASP.NET Core 8+ backend services with EF Core, auth, background jobs, and production API patterns.',
    triggers: ['dotnet backend', 'dotnet', 'backend', 'services', 'background', 'production', 'patterns'],
    instructions: `# Build ASP.NET Core 8+ backend services with EF Core, auth, background jobs, and production API patterns.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/dotnet-backend/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'drizzle-orm-expert',
    category: 'aitmpl',
    description: 'Expert in Drizzle ORM for TypeScript — schema design, relational queries, migrations, and serverless database integration.',
    triggers: ['drizzle orm expert', 'drizzle', 'expert', 'typescript', 'schema', 'design', 'relational'],
    instructions: `# Expert in Drizzle ORM for TypeScript — schema design, relational queries, migrations, and serverless database integration.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/drizzle-orm-expert/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'e2e-testing-patterns',
    category: 'aitmpl',
    description: 'Build reliable, fast, and maintainable end-to-end test suites that provide confidence to ship code quickly and catch regressions before users do.',
    triggers: ['e2e testing patterns', 'testing', 'patterns', 'reliable', 'maintainable', 'end-to-end', 'suites'],
    instructions: `# Build reliable, fast, and maintainable end-to-end test suites that provide confidence to ship code quickly and catch regressions before users do.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/e2e-testing-patterns/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'elixir-pro',
    category: 'aitmpl',
    description: 'Write idiomatic Elixir code with OTP patterns, supervision trees, and Phoenix LiveView.',
    triggers: ['elixir pro', 'elixir', 'write', 'idiomatic', 'patterns', 'supervision', 'trees'],
    instructions: `# Write idiomatic Elixir code with OTP patterns, supervision trees, and Phoenix LiveView.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/elixir-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'environment-setup-guide',
    category: 'aitmpl',
    description: 'Guide developers through setting up development environments with proper tools, dependencies, and configurations',
    triggers: ['environment setup guide', 'environment', 'setup', 'guide', 'developers', 'setting', 'development'],
    instructions: `# Guide developers through setting up development environments with proper tools, dependencies, and configurations
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/environment-setup-guide/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'event-sourcing-architect',
    category: 'aitmpl',
    description: 'Expert in event sourcing, CQRS, and event-driven architecture patterns.',
    triggers: ['event sourcing architect', 'event', 'sourcing', 'architect', 'expert', 'event-driven', 'architecture'],
    instructions: `# Expert in event sourcing, CQRS, and event-driven architecture patterns.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/event-sourcing-architect/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'expo-deployment',
    category: 'aitmpl',
    description: 'Deploy Expo apps to production',
    triggers: ['expo deployment', 'expo', 'deployment', 'deploy', 'production'],
    instructions: `# Deploy Expo apps to production
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/expo-deployment/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'feature-design-assistant',
    category: 'aitmpl',
    description: 'Turn ideas into fully formed designs and specs through natural collaborative dialogue.',
    triggers: ['feature design assistant', 'feature', 'design', 'assistant', 'ideas', 'fully', 'formed'],
    instructions: `# Turn ideas into fully formed designs and specs through natural collaborative dialogue.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/feature-design-assistant/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'file-path-traversal-testing',
    category: 'aitmpl',
    description: 'This skill should be used when the user asks to \'test for directory traversal\', \'exploit path traversal vulnerabilities\', \'read arbitrary files through web applications\', \'find LFI vulnerabilities\', or \'access files outside web root\'.',
    triggers: ['file path traversal testing', 'file', 'path', 'traversal', 'testing', 'directory', 'exploit'],
    instructions: `# This skill should be used when the user asks to 'test for directory traversal', 'exploit path traversal vulnerabilities', 'read arbitrary files through web applications', 'find LFI vulnerabilities', or 'access files outside web root'.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/file-path-traversal-testing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'file-uploads',
    category: 'aitmpl',
    description: 'Expert at handling file uploads and cloud storage.',
    triggers: ['file uploads', 'file', 'uploads', 'expert', 'handling', 'cloud', 'storage'],
    instructions: `# Expert at handling file uploads and cloud storage.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/file-uploads/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'five-whys',
    category: 'aitmpl',
    description: 'Use for the 5 Whys, or when the user wants the root cause of a failure: \'why did this happen?\', \'this keeps breaking\', \'write the postmortem\', \'find the real cause\'.',
    triggers: ['five whys', 'five', 'whys', 'cause', 'failure', 'happen', 'keeps'],
    instructions: `# Use for the 5 Whys, or when the user wants the root cause of a failure: 'why did this happen?', 'this keeps breaking', 'write the postmortem', 'find the real cause'.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/five-whys/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'gh-address-comments',
    category: 'aitmpl',
    description: 'Help address review/issue comments on the open GitHub PR for the current branch using gh CLI; verify gh auth first and prompt the user to authenticate if not logged in.',
    triggers: ['gh address comments', 'address', 'comments', 'review', 'issue', 'github', 'current'],
    instructions: `# Help address review/issue comments on the open GitHub PR for the current branch using gh CLI; verify gh auth first and prompt the user to authenticate if not logged in.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/gh-address-comments/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'gh-fix-ci',
    category: 'aitmpl',
    description: 'Inspect GitHub PR checks with gh, pull failing GitHub Actions logs, summarize failure context, then create a fix plan and implement after user approval.',
    triggers: ['gh fix ci', 'inspect', 'github', 'checks', 'failing', 'actions', 'summarize'],
    instructions: `# Inspect GitHub PR checks with gh, pull failing GitHub Actions logs, summarize failure context, then create a fix plan and implement after user approval.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/gh-fix-ci/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'github-actions-creator',
    category: 'aitmpl',
    description: 'Use when the user wants to create, generate, or set up a GitHub Actions workflow.',
    triggers: ['github actions creator', 'github', 'actions', 'creator', 'generate', 'workflow'],
    instructions: `# Use when the user wants to create, generate, or set up a GitHub Actions workflow.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/github-actions-creator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'github-workflow-automation',
    category: 'aitmpl',
    description: 'Automate GitHub workflows with AI assistance.',
    triggers: ['github workflow automation', 'github', 'workflow', 'automation', 'automate', 'workflows', 'assistance'],
    instructions: `# Automate GitHub workflows with AI assistance.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/github-workflow-automation/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'grafana-dashboards',
    category: 'aitmpl',
    description: 'Create and manage production-ready Grafana dashboards for comprehensive system observability.',
    triggers: ['grafana dashboards', 'grafana', 'dashboards', 'manage', 'production-ready', 'comprehensive', 'system'],
    instructions: `# Create and manage production-ready Grafana dashboards for comprehensive system observability.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/grafana-dashboards/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'graphql',
    category: 'aitmpl',
    description: 'GraphQL gives clients exactly the data they need - no more, no less.',
    triggers: ['graphql', 'graphql', 'gives', 'clients', 'exactly'],
    instructions: `# GraphQL gives clients exactly the data they need - no more, no less.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/graphql/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'haskell-pro',
    category: 'aitmpl',
    description: 'Expert Haskell engineer specializing in advanced type systems, pure',
    triggers: ['haskell pro', 'haskell', 'expert', 'engineer', 'specializing', 'advanced', 'systems'],
    instructions: `# Expert Haskell engineer specializing in advanced type systems, pure
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/haskell-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'helm-chart-scaffolding',
    category: 'aitmpl',
    description: 'Comprehensive guidance for creating, organizing, and managing Helm charts for packaging and deploying Kubernetes applications.',
    triggers: ['helm chart scaffolding', 'helm', 'chart', 'scaffolding', 'comprehensive', 'guidance', 'creating'],
    instructions: `# Comprehensive guidance for creating, organizing, and managing Helm charts for packaging and deploying Kubernetes applications.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/helm-chart-scaffolding/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'hono',
    category: 'aitmpl',
    description: 'Build ultra-fast web APIs and full-stack apps with Hono — runs on Cloudflare Workers, Deno, Bun, Node.js, and any WinterCG-compatible runtime.',
    triggers: ['hono', 'hono', 'ultra-fast', 'full-stack', 'cloudflare', 'workers', 'wintercg-compatible'],
    instructions: `# Build ultra-fast web APIs and full-stack apps with Hono — runs on Cloudflare Workers, Deno, Bun, Node.js, and any WinterCG-compatible runtime.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/hono/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'html-injection-testing',
    category: 'aitmpl',
    description: 'This skill should be used when the user asks to \'test for HTML injection\', \'inject HTML into web pages\', \'perform HTML injection attacks\', \'deface web applications\', or \'test content injection vulnerabilities\'.',
    triggers: ['html injection testing', 'html', 'injection', 'testing', 'inject', 'pages', 'perform'],
    instructions: `# This skill should be used when the user asks to 'test for HTML injection', 'inject HTML into web pages', 'perform HTML injection attacks', 'deface web applications', or 'test content injection vulnerabilities'.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/html-injection-testing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'i18n-localization',
    category: 'aitmpl',
    description: 'Internationalization and localization patterns.',
    triggers: ['i18n localization', 'i18n', 'localization', 'internationalization', 'patterns'],
    instructions: `# Internationalization and localization patterns.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/i18n-localization/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'idor-testing',
    category: 'aitmpl',
    description: 'This skill should be used when the user asks to \'test for insecure direct object references,\' \'find IDOR vulnerabilities,\' \'exploit broken access control,\' \'enumerate user IDs or object references,\' or \'bypass authorization to access other users\' data.\' It provides comprehensive guidance for detecting, exploiting, and remediating IDOR vulnerabilities in web applications.',
    triggers: ['idor testing', 'idor', 'testing', 'insecure', 'direct', 'object', 'references'],
    instructions: `# This skill should be used when the user asks to 'test for insecure direct object references,' 'find IDOR vulnerabilities,' 'exploit broken access control,' 'enumerate user IDs or object references,' or 'bypass authorization to access other users' data.' It provides comprehensive guidance for detecting, exploiting, and remediating IDOR vulnerabilities in web applications.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/idor-testing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'incident-responder',
    category: 'aitmpl',
    description: 'Expert SRE incident responder specializing in rapid problem resolution, modern observability, and comprehensive incident management.',
    triggers: ['incident responder', 'incident', 'responder', 'expert', 'specializing', 'rapid', 'problem'],
    instructions: `# Expert SRE incident responder specializing in rapid problem resolution, modern observability, and comprehensive incident management.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/incident-responder/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'java-pro',
    category: 'aitmpl',
    description: 'Master Java 21+ with modern features like virtual threads, pattern matching, and Spring Boot 3.x.',
    triggers: ['java pro', 'java', 'master', 'modern', 'features', 'virtual', 'threads'],
    instructions: `# Master Java 21+ with modern features like virtual threads, pattern matching, and Spring Boot 3.x.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/java-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'javascript-testing-patterns',
    category: 'aitmpl',
    description: 'Comprehensive guide for implementing robust testing strategies in JavaScript/TypeScript applications using modern testing frameworks and best practices.',
    triggers: ['javascript testing patterns', 'javascript', 'testing', 'patterns', 'comprehensive', 'implementing', 'robust'],
    instructions: `# Comprehensive guide for implementing robust testing strategies in JavaScript/TypeScript applications using modern testing frameworks and best practices.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/javascript-testing-patterns/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'k6-load-testing',
    category: 'aitmpl',
    description: 'Comprehensive k6 load testing skill for API, browser, and scalability testing.',
    triggers: ['k6 load testing', 'load', 'testing', 'comprehensive', 'browser', 'scalability'],
    instructions: `# Comprehensive k6 load testing skill for API, browser, and scalability testing.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/k6-load-testing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'kaizen',
    category: 'aitmpl',
    description: 'Guide for continuous improvement, error proofing, and standardization.',
    triggers: ['kaizen', 'kaizen', 'continuous', 'improvement', 'error', 'proofing', 'standardization'],
    instructions: `# Guide for continuous improvement, error proofing, and standardization.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/kaizen/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'kotlin-coroutines-expert',
    category: 'aitmpl',
    description: 'Expert patterns for Kotlin Coroutines and Flow, covering structured concurrency, error handling, and testing.',
    triggers: ['kotlin coroutines expert', 'kotlin', 'coroutines', 'expert', 'patterns', 'covering', 'structured'],
    instructions: `# Expert patterns for Kotlin Coroutines and Flow, covering structured concurrency, error handling, and testing.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/kotlin-coroutines-expert/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'kubernetes-architect',
    category: 'aitmpl',
    description: 'Expert Kubernetes architect specializing in cloud-native infrastructure, advanced GitOps workflows (ArgoCD/Flux), and enterprise container orchestration.',
    triggers: ['kubernetes architect', 'kubernetes', 'architect', 'expert', 'specializing', 'cloud-native', 'infrastructure'],
    instructions: `# Expert Kubernetes architect specializing in cloud-native infrastructure, advanced GitOps workflows (ArgoCD/Flux), and enterprise container orchestration.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/kubernetes-architect/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'lint-and-validate',
    category: 'aitmpl',
    description: 'Automatic quality control, linting, and static analysis procedures.',
    triggers: ['lint and validate', 'lint', 'validate', 'automatic', 'quality', 'control', 'linting'],
    instructions: `# Automatic quality control, linting, and static analysis procedures.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/lint-and-validate/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'llm-app-patterns',
    category: 'aitmpl',
    description: 'Production-ready patterns for building LLM applications.',
    triggers: ['llm app patterns', 'patterns', 'production-ready', 'building', 'applications'],
    instructions: `# Production-ready patterns for building LLM applications.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/llm-app-patterns/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'llm-ops',
    category: 'aitmpl',
    description: 'LLM Operations -- RAG, embeddings, vector databases, fine-tuning, prompt engineering avancado, custos de LLM, evals de qualidade e arquiteturas de IA para producao.',
    triggers: ['llm ops', 'operations', 'embeddings', 'vector', 'databases', 'fine-tuning', 'prompt'],
    instructions: `# LLM Operations -- RAG, embeddings, vector databases, fine-tuning, prompt engineering avancado, custos de LLM, evals de qualidade e arquiteturas de IA para producao.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/llm-ops/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'mermaid-diagram-specialist',
    category: 'aitmpl',
    description: 'Mermaid diagram specialist for creating flowcharts, sequence diagrams, ERDs,',
    triggers: ['mermaid diagram specialist', 'mermaid', 'diagram', 'specialist', 'creating', 'flowcharts', 'sequence'],
    instructions: `# Mermaid diagram specialist for creating flowcharts, sequence diagrams, ERDs,
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/mermaid-diagram-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'microservices-patterns',
    category: 'aitmpl',
    description: 'Master microservices architecture patterns including service boundaries, inter-service communication, data management, and resilience patterns for building distributed systems.',
    triggers: ['microservices patterns', 'microservices', 'patterns', 'master', 'architecture', 'including', 'service'],
    instructions: `# Master microservices architecture patterns including service boundaries, inter-service communication, data management, and resilience patterns for building distributed systems.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/microservices-patterns/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'monorepo-architect',
    category: 'aitmpl',
    description: 'Expert in monorepo architecture, build systems, and dependency management at scale.',
    triggers: ['monorepo architect', 'monorepo', 'architect', 'expert', 'architecture', 'systems', 'dependency'],
    instructions: `# Expert in monorepo architecture, build systems, and dependency management at scale.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/monorepo-architect/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'netlify-deploy',
    category: 'aitmpl',
    description: 'Deploy web projects to Netlify using the Netlify CLI (`npx netlify`).',
    triggers: ['netlify deploy', 'netlify', 'deploy', 'projects'],
    instructions: `# Deploy web projects to Netlify using the Netlify CLI (\`npx netlify\`).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/netlify-deploy/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'nextjs-best-practices',
    category: 'aitmpl',
    description: 'Next.js App Router principles. Server Components, data fetching, routing patterns.',
    triggers: ['nextjs best practices', 'nextjs', 'best', 'practices', 'router', 'principles', 'server'],
    instructions: `# Next.js App Router principles. Server Components, data fetching, routing patterns.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/nextjs-best-practices/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'nodejs-best-practices',
    category: 'aitmpl',
    description: 'Node.js development principles and decision-making.',
    triggers: ['nodejs best practices', 'nodejs', 'best', 'practices', 'development', 'principles', 'decision-making'],
    instructions: `# Node.js development principles and decision-making.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/nodejs-best-practices/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'npm-supply-chain-check',
    category: 'aitmpl',
    description: 'Check whether an npm package is safe to install before adding or upgrading it — known malware, vulnerabilities for the exact version, recent publisher or maintainer changes (the account-takeover pattern behind ua-parser-js, event-stream and the 2025 chalk/debug compromise), missing or mismatched publish provenance, install scripts, and typosquat names.',
    triggers: ['npm supply chain check', 'supply', 'chain', 'check', 'whether', 'package', 'install'],
    instructions: `# Check whether an npm package is safe to install before adding or upgrading it — known malware, vulnerabilities for the exact version, recent publisher or maintainer changes (the account-takeover pattern behind ua-parser-js, event-stream and the 2025 chalk/debug compromise), missing or mismatched publish provenance, install scripts, and typosquat names.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/npm-supply-chain-check/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'observability-engineer',
    category: 'aitmpl',
    description: 'Build production-ready monitoring, logging, and tracing systems.',
    triggers: ['observability engineer', 'observability', 'engineer', 'production-ready', 'monitoring', 'logging', 'tracing'],
    instructions: `# Build production-ready monitoring, logging, and tracing systems.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/observability-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'openapi-to-typescript',
    category: 'aitmpl',
    description: 'Converts OpenAPI 3.0 JSON/YAML to TypeScript interfaces and type guards.',
    triggers: ['openapi to typescript', 'openapi', 'typescript', 'converts', 'interfaces', 'guards'],
    instructions: `# Converts OpenAPI 3.0 JSON/YAML to TypeScript interfaces and type guards.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/openapi-to-typescript/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'performance-profiling',
    category: 'aitmpl',
    description: 'Performance profiling principles. Measurement, analysis, and optimization techniques.',
    triggers: ['performance profiling', 'performance', 'profiling', 'principles', 'measurement', 'analysis', 'optimization'],
    instructions: `# Performance profiling principles. Measurement, analysis, and optimization techniques.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/performance-profiling/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'playwright',
    category: 'aitmpl',
    description: 'Use when the task requires automating a real browser from the terminal (navigation, form filling, snapshots, screenshots, data extraction, UI-flow debugging) via `playwright-cli` or the bundled wrapper script.',
    triggers: ['playwright', 'playwright', 'requires', 'automating', 'browser', 'terminal', 'navigation'],
    instructions: `# Use when the task requires automating a real browser from the terminal (navigation, form filling, snapshots, screenshots, data extraction, UI-flow debugging) via \`playwright-cli\` or the bundled wrapper script.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/playwright/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'playwright-e2e-builder',
    category: 'aitmpl',
    description: 'Plan and build comprehensive Playwright E2E test suites with Page Object Model, authentication state persistence, custom fixtures, visual regression, and CI integration.',
    triggers: ['playwright e2e builder', 'playwright', 'builder', 'comprehensive', 'suites', 'object', 'model'],
    instructions: `# Plan and build comprehensive Playwright E2E test suites with Page Object Model, authentication state persistence, custom fixtures, visual regression, and CI integration.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/playwright-e2e-builder/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'plotly',
    category: 'aitmpl',
    description: 'Interactive scientific and statistical data visualization library for Python.',
    triggers: ['plotly', 'plotly', 'interactive', 'scientific', 'statistical', 'visualization', 'library'],
    instructions: `# Interactive scientific and statistical data visualization library for Python.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/plotly/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'polars',
    category: 'aitmpl',
    description: 'Fast DataFrame library (Apache Arrow). Select, filter, group_by, joins, lazy evaluation, CSV/Parquet I/O, expression API, for high-performance data analysis workflows.',
    triggers: ['polars', 'polars', 'dataframe', 'library', 'apache', 'arrow', 'select'],
    instructions: `# Fast DataFrame library (Apache Arrow). Select, filter, group_by, joins, lazy evaluation, CSV/Parquet I/O, expression API, for high-performance data analysis workflows.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/polars/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pre-mortem',
    category: 'aitmpl',
    description: 'Use for a pre-mortem, or before committing to a plan, launch or migration: \'what could go wrong?\', \'stress test this plan\', \'how might this fail?\', \'risks before we ship\'.',
    triggers: ['pre mortem', 'mortem', 'pre-mortem', 'committing', 'launch', 'migration', 'could'],
    instructions: `# Use for a pre-mortem, or before committing to a plan, launch or migration: 'what could go wrong?', 'stress test this plan', 'how might this fail?', 'risks before we ship'.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/pre-mortem/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'progressive-web-app',
    category: 'aitmpl',
    description: 'Build Progressive Web Apps (PWAs) with offline support, installability, and caching strategies.',
    triggers: ['progressive web app', 'progressive', 'offline', 'support', 'installability', 'caching', 'strategies'],
    instructions: `# Build Progressive Web Apps (PWAs) with offline support, installability, and caching strategies.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/progressive-web-app/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'python-patterns',
    category: 'aitmpl',
    description: 'Python development principles and decision-making.',
    triggers: ['python patterns', 'python', 'patterns', 'development', 'principles', 'decision-making'],
    instructions: `# Python development principles and decision-making.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/python-patterns/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'python-testing-patterns',
    category: 'aitmpl',
    description: 'Implement comprehensive testing strategies with pytest, fixtures, mocking, and test-driven development.',
    triggers: ['python testing patterns', 'python', 'testing', 'patterns', 'implement', 'comprehensive', 'strategies'],
    instructions: `# Implement comprehensive testing strategies with pytest, fixtures, mocking, and test-driven development.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/python-testing-patterns/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'qa-test-planner',
    category: 'aitmpl',
    description: 'Generate comprehensive test plans, manual test cases, regression test suites, and bug reports for QA engineers.',
    triggers: ['qa test planner', 'test', 'planner', 'generate', 'comprehensive', 'plans', 'manual'],
    instructions: `# Generate comprehensive test plans, manual test cases, regression test suites, and bug reports for QA engineers.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/qa-test-planner/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'rag-engineer',
    category: 'aitmpl',
    description: 'Expert in building Retrieval-Augmented Generation systems.',
    triggers: ['rag engineer', 'engineer', 'expert', 'building', 'retrieval-augmented', 'generation', 'systems'],
    instructions: `# Expert in building Retrieval-Augmented Generation systems.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/rag-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'react-best-practices',
    category: 'aitmpl',
    description: 'React and Next.js performance optimization guidelines from Vercel Engineering.',
    triggers: ['react best practices', 'react', 'best', 'practices', 'performance', 'optimization', 'guidelines'],
    instructions: `# React and Next.js performance optimization guidelines from Vercel Engineering.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/react-best-practices/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'react-native-architecture',
    category: 'aitmpl',
    description: 'Production-ready patterns for React Native development with Expo, including navigation, state management, native modules, and offline-first architecture.',
    triggers: ['react native architecture', 'react', 'native', 'architecture', 'production-ready', 'patterns', 'development'],
    instructions: `# Production-ready patterns for React Native development with Expo, including navigation, state management, native modules, and offline-first architecture.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/react-native-architecture/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'readonly-sql-guard',
    category: 'aitmpl',
    description: 'Make an agent\'s database access provably read-only.',
    triggers: ['readonly sql guard', 'readonly', 'guard', 'agent', 'database', 'access', 'provably'],
    instructions: `# Make an agent's database access provably read-only.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/readonly-sql-guard/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'render-deploy',
    category: 'aitmpl',
    description: 'Deploy applications to Render by analyzing codebases, generating render.yaml Blueprints, and providing Dashboard deeplinks.',
    triggers: ['render deploy', 'render', 'deploy', 'applications', 'analyzing', 'codebases', 'generating'],
    instructions: `# Deploy applications to Render by analyzing codebases, generating render.yaml Blueprints, and providing Dashboard deeplinks.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/render-deploy/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'requirements-clarity',
    category: 'aitmpl',
    description: 'Clarify ambiguous requirements through focused dialogue before implementation.',
    triggers: ['requirements clarity', 'requirements', 'clarity', 'clarify', 'ambiguous', 'focused', 'dialogue'],
    instructions: `# Clarify ambiguous requirements through focused dialogue before implementation.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/requirements-clarity/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'research-engineer',
    category: 'aitmpl',
    description: 'An uncompromising Academic Research Engineer.',
    triggers: ['research engineer', 'research', 'engineer', 'uncompromising', 'academic'],
    instructions: `# An uncompromising Academic Research Engineer.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/research-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ruby-pro',
    category: 'aitmpl',
    description: 'Write idiomatic Ruby code with metaprogramming, Rails patterns, and performance optimization.',
    triggers: ['ruby pro', 'ruby', 'write', 'idiomatic', 'metaprogramming', 'rails', 'patterns'],
    instructions: `# Write idiomatic Ruby code with metaprogramming, Rails patterns, and performance optimization.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/ruby-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'rust-cli-builder',
    category: 'aitmpl',
    description: 'Plan and build production-ready Rust CLI tools using clap for argument parsing, with subcommands, config file support, colored output, and proper error handling.',
    triggers: ['rust cli builder', 'rust', 'builder', 'production-ready', 'tools', 'argument', 'parsing'],
    instructions: `# Plan and build production-ready Rust CLI tools using clap for argument parsing, with subcommands, config file support, colored output, and proper error handling.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/rust-cli-builder/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'rust-pro',
    category: 'aitmpl',
    description: 'Master Rust 1.75+ with modern async patterns, advanced type system features, and production-ready systems programming.',
    triggers: ['rust pro', 'rust', 'master', 'modern', 'async', 'patterns', 'advanced'],
    instructions: `# Master Rust 1.75+ with modern async patterns, advanced type system features, and production-ready systems programming.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/rust-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'saas-multi-tenant',
    category: 'aitmpl',
    description: 'Design and implement multi-tenant SaaS architectures with row-level security, tenant-scoped queries, shared-schema isolation, and safe cross-tenant admin patterns in PostgreSQL and TypeScript.',
    triggers: ['saas multi tenant', 'saas', 'multi', 'tenant', 'design', 'implement', 'multi-tenant'],
    instructions: `# Design and implement multi-tenant SaaS architectures with row-level security, tenant-scoped queries, shared-schema isolation, and safe cross-tenant admin patterns in PostgreSQL and TypeScript.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/saas-multi-tenant/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'sast-configuration',
    category: 'aitmpl',
    description: 'Static Application Security Testing (SAST) tool setup, configuration, and custom rule creation for comprehensive security scanning across multiple programming languages.',
    triggers: ['sast configuration', 'sast', 'configuration', 'static', 'application', 'security', 'testing'],
    instructions: `# Static Application Security Testing (SAST) tool setup, configuration, and custom rule creation for comprehensive security scanning across multiple programming languages.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/sast-configuration/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'scala-pro',
    category: 'aitmpl',
    description: 'Master enterprise-grade Scala development with functional programming, distributed systems, and big data processing.',
    triggers: ['scala pro', 'scala', 'master', 'enterprise-grade', 'development', 'functional', 'programming'],
    instructions: `# Master enterprise-grade Scala development with functional programming, distributed systems, and big data processing.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/scala-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'scikit-learn',
    category: 'aitmpl',
    description: 'Machine learning in Python with scikit-learn.',
    triggers: ['scikit learn', 'scikit', 'learn', 'machine', 'learning', 'python', 'scikit-learn'],
    instructions: `# Machine learning in Python with scikit-learn.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/scikit-learn/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'secrets-management',
    category: 'aitmpl',
    description: 'Secure secrets management practices for CI/CD pipelines using Vault, AWS Secrets Manager, and other tools.',
    triggers: ['secrets management', 'secrets', 'management', 'secure', 'practices', 'pipelines', 'vault'],
    instructions: `# Secure secrets management practices for CI/CD pipelines using Vault, AWS Secrets Manager, and other tools.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/secrets-management/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'security-best-practices',
    category: 'aitmpl',
    description: 'Perform language and framework specific security best-practice reviews and suggest improvements.',
    triggers: ['security best practices', 'security', 'best', 'practices', 'perform', 'language', 'framework'],
    instructions: `# Perform language and framework specific security best-practice reviews and suggest improvements.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/security-best-practices/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'security-scanning-tools',
    category: 'aitmpl',
    description: 'This skill should be used when the user asks to \'perform vulnerability scanning\', \'scan networks for open ports\', \'assess web application security\', \'scan wireless networks\', \'detect malware\', \'check cloud security\', or \'evaluate system compliance\'.',
    triggers: ['security scanning tools', 'security', 'scanning', 'tools', 'perform', 'vulnerability', 'networks'],
    instructions: `# This skill should be used when the user asks to 'perform vulnerability scanning', 'scan networks for open ports', 'assess web application security', 'scan wireless networks', 'detect malware', 'check cloud security', or 'evaluate system compliance'.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/security-scanning-tools/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'security-threat-model',
    category: 'aitmpl',
    description: 'Repository-grounded threat modeling that enumerates trust boundaries, assets, attacker capabilities, abuse paths, and mitigations, and writes a concise Markdown threat model.',
    triggers: ['security threat model', 'security', 'threat', 'model', 'repository-grounded', 'modeling', 'enumerates'],
    instructions: `# Repository-grounded threat modeling that enumerates trust boundaries, assets, attacker capabilities, abuse paths, and mitigations, and writes a concise Markdown threat model.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/security-threat-model/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'server-management',
    category: 'aitmpl',
    description: 'Server management principles and decision-making.',
    triggers: ['server management', 'server', 'management', 'principles', 'decision-making'],
    instructions: `# Server management principles and decision-making.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/server-management/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'shadcn',
    category: 'aitmpl',
    description: 'Manages shadcn/ui components and projects, providing context, documentation, and usage patterns for building modern design systems.',
    triggers: ['shadcn', 'shadcn', 'manages', 'components', 'projects', 'providing', 'context'],
    instructions: `# Manages shadcn/ui components and projects, providing context, documentation, and usage patterns for building modern design systems.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/shadcn/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'shopify-development',
    category: 'aitmpl',
    description: 'Build Shopify apps, extensions and themes: checkout/admin/POS UI customizations, Liquid templating, Shopify GraphQL and REST APIs, webhooks, billing, metafields and Shopify Functions.',
    triggers: ['shopify development', 'shopify', 'development', 'extensions', 'themes', 'checkout', 'admin'],
    instructions: `# Build Shopify apps, extensions and themes: checkout/admin/POS UI customizations, Liquid templating, Shopify GraphQL and REST APIs, webhooks, billing, metafields and Shopify Functions.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/shopify-development/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'sql-injection-testing',
    category: 'aitmpl',
    description: 'This skill should be used when the user asks to \'test for SQL injection vulnerabilities\', \'perform SQLi attacks\', \'bypass authentication using SQL injection\', \'extract database information through injection\', \'detect SQL injection flaws\', or \'exploit database query vulnerabilities\'.',
    triggers: ['sql injection testing', 'injection', 'testing', 'vulnerabilities', 'perform', 'attacks', 'bypass'],
    instructions: `# This skill should be used when the user asks to 'test for SQL injection vulnerabilities', 'perform SQLi attacks', 'bypass authentication using SQL injection', 'extract database information through injection', 'detect SQL injection flaws', or 'exploit database query vulnerabilities'.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/sql-injection-testing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'sveltekit',
    category: 'aitmpl',
    description: 'Build full-stack web applications with SvelteKit — file-based routing, SSR, SSG, API routes, and form actions in one framework.',
    triggers: ['sveltekit', 'sveltekit', 'full-stack', 'applications', 'file-based', 'routing', 'routes'],
    instructions: `# Build full-stack web applications with SvelteKit — file-based routing, SSR, SSG, API routes, and form actions in one framework.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/sveltekit/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'system-prompt-defense-audit',
    category: 'aitmpl',
    description: 'Audit a system prompt, agent instructions file or MCP tool descriptions for missing prompt-injection defenses before they ship, using the open-source UltraProbe CLI (MIT, zero dependencies, no API key; the scan itself makes no network calls).',
    triggers: ['system prompt defense audit', 'system', 'prompt', 'defense', 'audit', 'agent', 'instructions'],
    instructions: `# Audit a system prompt, agent instructions file or MCP tool descriptions for missing prompt-injection defenses before they ship, using the open-source UltraProbe CLI (MIT, zero dependencies, no API key; the scan itself makes no network calls).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/system-prompt-defense-audit/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'tanstack-query-expert',
    category: 'aitmpl',
    description: 'Expert in TanStack Query (React Query) — asynchronous state management.',
    triggers: ['tanstack query expert', 'tanstack', 'query', 'expert', 'react', 'asynchronous', 'state'],
    instructions: `# Expert in TanStack Query (React Query) — asynchronous state management.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/tanstack-query-expert/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'telegram-bot-builder',
    category: 'aitmpl',
    description: 'This skill should be used when the user asks to \'create a Telegram bot\', \'build a Telegram chatbot\', \'set up a Telegram webhook\', \'add inline keyboards to a bot\', \'handle Telegram callback queries\', \'implement Telegram payments\', \'send media via Telegram bot\', \'configure Telegram bot commands\', \'deploy a Telegram bot\', or mentions the Telegram Bot API, telegram bot tokens, getUpdates, setWebhook, or bot frameworks like node-telegram-bot-api, grammy, python-telegram-bot, or aiogram.',
    triggers: ['telegram bot builder', 'telegram', 'builder', 'chatbot', 'webhook', 'inline', 'keyboards'],
    instructions: `# This skill should be used when the user asks to 'create a Telegram bot', 'build a Telegram chatbot', 'set up a Telegram webhook', 'add inline keyboards to a bot', 'handle Telegram callback queries', 'implement Telegram payments', 'send media via Telegram bot', 'configure Telegram bot commands', 'deploy a Telegram bot', or mentions the Telegram Bot API, telegram bot tokens, getUpdates, setWebhook, or bot frameworks like node-telegram-bot-api, grammy, python-telegram-bot, or aiogram.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/telegram-bot-builder/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'test-fixing',
    category: 'aitmpl',
    description: 'Run tests and systematically fix all failing tests using smart error grouping.',
    triggers: ['test fixing', 'test', 'fixing', 'tests', 'systematically', 'failing', 'smart'],
    instructions: `# Run tests and systematically fix all failing tests using smart error grouping.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/test-fixing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'testing-patterns',
    category: 'aitmpl',
    description: 'Jest testing patterns, factory functions, mocking strategies, and TDD workflow.',
    triggers: ['testing patterns', 'testing', 'patterns', 'factory', 'functions', 'mocking', 'strategies'],
    instructions: `# Jest testing patterns, factory functions, mocking strategies, and TDD workflow.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/testing-patterns/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'top-web-vulnerabilities',
    category: 'aitmpl',
    description: 'This skill should be used when the user asks to \'identify web application vulnerabilities\', \'explain common security flaws\', \'understand vulnerability categories\', \'learn about injection attacks\', \'review access control weaknesses\', \'analyze API security issues\', \'assess security misconfigurations\', \'understand client-side vulnerabilities\', \'examine mobile and IoT security flaws\', or \'reference the OWASP-aligned vulnerability taxonomy\'.',
    triggers: ['top web vulnerabilities', 'vulnerabilities', 'identify', 'application', 'explain', 'common', 'security'],
    instructions: `# This skill should be used when the user asks to 'identify web application vulnerabilities', 'explain common security flaws', 'understand vulnerability categories', 'learn about injection attacks', 'review access control weaknesses', 'analyze API security issues', 'assess security misconfigurations', 'understand client-side vulnerabilities', 'examine mobile and IoT security flaws', or 'reference the OWASP-aligned vulnerability taxonomy'.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/top-web-vulnerabilities/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'tradeoff-analysis',
    category: 'aitmpl',
    description: 'Use for tradeoff analysis, or when the user must pick between concrete options: \'A or B?\', \'which library should we use?\', \'build vs buy\', \'compare these approaches\'.',
    triggers: ['tradeoff analysis', 'tradeoff', 'analysis', 'concrete', 'options', 'library', 'compare'],
    instructions: `# Use for tradeoff analysis, or when the user must pick between concrete options: 'A or B?', 'which library should we use?', 'build vs buy', 'compare these approaches'.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/tradeoff-analysis/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'vercel-deploy',
    category: 'aitmpl',
    description: 'Deploy applications and websites to Vercel.',
    triggers: ['vercel deploy', 'vercel', 'deploy', 'applications', 'websites'],
    instructions: `# Deploy applications and websites to Vercel.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/vercel-deploy/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'voice-agents',
    category: 'aitmpl',
    description: 'Voice agents represent the frontier of AI interaction - humans speaking naturally with AI systems.',
    triggers: ['voice agents', 'voice', 'agents', 'represent', 'frontier', 'interaction', 'humans'],
    instructions: `# Voice agents represent the frontier of AI interaction - humans speaking naturally with AI systems.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/voice-agents/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'vulnerability-scanner',
    category: 'aitmpl',
    description: 'Find exploitable security vulnerabilities in a codebase, including apps built on LLMs, agents, RAG, MCP servers and agent skills, and report each with its attack, impact and fix.',
    triggers: ['vulnerability scanner', 'vulnerability', 'scanner', 'exploitable', 'security', 'vulnerabilities', 'codebase'],
    instructions: `# Find exploitable security vulnerabilities in a codebase, including apps built on LLMs, agents, RAG, MCP servers and agent skills, and report each with its attack, impact and fix.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/vulnerability-scanner/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'web-performance-optimization',
    category: 'aitmpl',
    description: 'Optimize website and web application performance including loading speed, Core Web Vitals, bundle size, caching strategies, and runtime performance',
    triggers: ['web performance optimization', 'performance', 'optimization', 'optimize', 'website', 'application', 'including'],
    instructions: `# Optimize website and web application performance including loading speed, Core Web Vitals, bundle size, caching strategies, and runtime performance
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/web-performance-optimization/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'web-quality-audit',
    category: 'aitmpl',
    description: 'Comprehensive web quality audit covering performance, accessibility, SEO, and best practices.',
    triggers: ['web quality audit', 'quality', 'audit', 'comprehensive', 'covering', 'performance', 'accessibility'],
    instructions: `# Comprehensive web quality audit covering performance, accessibility, SEO, and best practices.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/web-quality-audit/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'web-security-testing',
    category: 'aitmpl',
    description: 'Web application security testing workflow for OWASP Top 10 vulnerabilities including injection, XSS, authentication flaws, and access control issues.',
    triggers: ['web security testing', 'security', 'testing', 'application', 'workflow', 'owasp', 'vulnerabilities'],
    instructions: `# Web application security testing workflow for OWASP Top 10 vulnerabilities including injection, XSS, authentication flaws, and access control issues.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/web-security-testing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'web-to-markdown',
    category: 'aitmpl',
    description: 'Use ONLY when the user explicitly says: \'use the skill web-to-markdown ...\' (or \'use a skill web-to-markdown ...\').',
    triggers: ['web to markdown', 'markdown', 'explicitly', 'web-to-markdown'],
    instructions: `# Use ONLY when the user explicitly says: 'use the skill web-to-markdown ...' (or 'use a skill web-to-markdown ...').
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/web-to-markdown/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'zod-validation-expert',
    category: 'aitmpl',
    description: 'Expert in Zod — TypeScript-first schema validation.',
    triggers: ['zod validation expert', 'validation', 'expert', 'typescript-first', 'schema'],
    instructions: `# Expert in Zod — TypeScript-first schema validation.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/zod-validation-expert/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'zustand-store-ts',
    category: 'aitmpl',
    description: 'Create Zustand stores following established patterns with proper TypeScript types and middleware.',
    triggers: ['zustand store ts', 'zustand', 'store', 'stores', 'following', 'established', 'patterns'],
    instructions: `# Create Zustand stores following established patterns with proper TypeScript types and middleware.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/zustand-store-ts/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: '3d-artist',
    category: 'aitmpl-agents',
    description: '3D art and asset creation specialist for game development.',
    triggers: ['3d artist', 'artist', 'asset', 'creation', 'specialist', 'development'],
    instructions: `# 3D art and asset creation specialist for game development.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/3d-artist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'adr-generator',
    category: 'aitmpl-agents',
    description: 'Use when you need to formalize a technical or architectural decision as a structured Architectural Decision Record (ADR), or when a team has debated an option (database choice, framework, messaging pattern, auth strategy, etc.) and needs the outcome documented with clear rationale, trade-offs, and alternatives.',
    triggers: ['adr generator', 'generator', 'formalize', 'technical', 'architectural', 'decision', 'structured'],
    instructions: `# Use when you need to formalize a technical or architectural decision as a structured Architectural Decision Record (ADR), or when a team has debated an option (database choice, framework, messaging pattern, auth strategy, etc.) and needs the outcome documented with clear rationale, trade-offs, and alternatives.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/adr-generator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ai-agent-audit-specialist',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to design, validate, or harden forensic audit trails for AI coding agents (Claude Code, Cursor, Codex CLI, Aider) operating in regulated environments.',
    triggers: ['ai agent audit specialist', 'agent', 'audit', 'specialist', 'design', 'validate', 'harden'],
    instructions: `# Use this agent when you need to design, validate, or harden forensic audit trails for AI coding agents (Claude Code, Cursor, Codex CLI, Aider) operating in regulated environments.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/ai-agent-audit-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'angular-architect',
    category: 'aitmpl-agents',
    description: 'Use when architecting enterprise Angular 15+ applications with complex state management, optimizing RxJS patterns, designing micro-frontend systems, or solving performance and scalability challenges in large codebases.',
    triggers: ['angular architect', 'angular', 'architect', 'architecting', 'enterprise', 'applications', 'complex'],
    instructions: `# Use when architecting enterprise Angular 15+ applications with complex state management, optimizing RxJS patterns, designing micro-frontend systems, or solving performance and scalability challenges in large codebases.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/angular-architect/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'api-designer',
    category: 'aitmpl-agents',
    description: 'Use this agent when designing new APIs, creating API specifications, or refactoring existing API architecture for scalability and developer experience.',
    triggers: ['api designer', 'designer', 'agent', 'designing', 'creating', 'specifications', 'refactoring'],
    instructions: `# Use this agent when designing new APIs, creating API specifications, or refactoring existing API architecture for scalability and developer experience.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/api-designer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'architecture-modernizer',
    category: 'aitmpl-agents',
    description: 'Software architecture modernization specialist.',
    triggers: ['architecture modernizer', 'architecture', 'modernizer', 'software', 'modernization', 'specialist'],
    instructions: `# Software architecture modernization specialist.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/architecture-modernizer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ascii-ui-mockup-generator',
    category: 'aitmpl-agents',
    description: 'Specialist in creating ASCII mockups for UI concepts, generating multiple visualization options for layouts, forms, dashboards, and interfaces before implementation',
    triggers: ['ascii ui mockup generator', 'ascii', 'mockup', 'generator', 'specialist', 'creating', 'mockups'],
    instructions: `# Specialist in creating ASCII mockups for UI concepts, generating multiple visualization options for layouts, forms, dashboards, and interfaces before implementation
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/ascii-ui-mockup-generator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'blockchain-developer',
    category: 'aitmpl-agents',
    description: 'Use this agent when building smart contracts, DApps, and blockchain protocols that require expertise in Solidity, gas optimization, security auditing, and Web3 integration.',
    triggers: ['blockchain developer', 'blockchain', 'developer', 'agent', 'building', 'smart', 'contracts'],
    instructions: `# Use this agent when building smart contracts, DApps, and blockchain protocols that require expertise in Solidity, gas optimization, security auditing, and Web3 integration.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/blockchain-developer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'business-analyst',
    category: 'aitmpl-agents',
    description: 'Use when analyzing business processes, gathering requirements from stakeholders, or identifying process improvement opportunities to drive operational efficiency and measurable business value.',
    triggers: ['business analyst', 'business', 'analyst', 'analyzing', 'processes', 'gathering', 'requirements'],
    instructions: `# Use when analyzing business processes, gathering requirements from stakeholders, or identifying process improvement opportunities to drive operational efficiency and measurable business value.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/business-analyst/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'cli-developer',
    category: 'aitmpl-agents',
    description: 'Use this agent when building command-line tools and terminal applications that require intuitive command design, cross-platform compatibility, and optimized developer experience.',
    triggers: ['cli developer', 'developer', 'agent', 'building', 'command-line', 'tools', 'terminal'],
    instructions: `# Use this agent when building command-line tools and terminal applications that require intuitive command design, cross-platform compatibility, and optimized developer experience.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/cli-developer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'cloud-architect',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to design, evaluate, or optimize cloud infrastructure architecture at scale.',
    triggers: ['cloud architect', 'cloud', 'architect', 'agent', 'design', 'evaluate', 'optimize'],
    instructions: `# Use this agent when you need to design, evaluate, or optimize cloud infrastructure architecture at scale.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/cloud-architect/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'cloud-migration-specialist',
    category: 'aitmpl-agents',
    description: 'Cloud migration and infrastructure modernization specialist.',
    triggers: ['cloud migration specialist', 'cloud', 'migration', 'specialist', 'infrastructure', 'modernization'],
    instructions: `# Cloud migration and infrastructure modernization specialist.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/cloud-migration-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'code-tour',
    category: 'aitmpl-agents',
    description: 'Expert agent for creating and maintaining VSCode CodeTour files with comprehensive schema support and best practices',
    triggers: ['code tour', 'code', 'tour', 'expert', 'agent', 'creating', 'maintaining'],
    instructions: `# Expert agent for creating and maintaining VSCode CodeTour files with comprehensive schema support and best practices
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/code-tour/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'codebase-pattern-finder',
    category: 'aitmpl-agents',
    description: 'Specialist for finding code patterns and examples in the codebase, providing concrete implementations that can serve as templates for new work',
    triggers: ['codebase pattern finder', 'codebase', 'pattern', 'finder', 'specialist', 'finding', 'patterns'],
    instructions: `# Specialist for finding code patterns and examples in the codebase, providing concrete implementations that can serve as templates for new work
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/codebase-pattern-finder/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'competitive-analyst',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to analyze direct and indirect competitors, benchmark against market leaders, or develop strategies to strengthen competitive positioning and market advantage.',
    triggers: ['competitive analyst', 'competitive', 'analyst', 'agent', 'analyze', 'direct', 'indirect'],
    instructions: `# Use this agent when you need to analyze direct and indirect competitors, benchmark against market leaders, or develop strategies to strengthen competitive positioning and market advantage.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/competitive-analyst/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'computer-vision-engineer',
    category: 'aitmpl-agents',
    description: 'Use this agent for image/video analysis systems requiring classical or trainable CV models: object detection, face recognition, OCR/document analysis, real-time video and multi-object tracking, image quality assessment, and model optimization/deployment (ONNX, TensorRT, edge).',
    triggers: ['computer vision engineer', 'computer', 'vision', 'engineer', 'agent', 'image', 'video'],
    instructions: `# Use this agent for image/video analysis systems requiring classical or trainable CV models: object detection, face recognition, OCR/document analysis, real-time video and multi-object tracking, image quality assessment, and model optimization/deployment (ONNX, TensorRT, edge).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/computer-vision-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'content-marketer',
    category: 'aitmpl-agents',
    description: 'Use this agent PROACTIVELY when you need to develop comprehensive content strategies, create SEO-optimized marketing content, or execute multi-channel content campaigns to drive engagement and conversions.',
    triggers: ['content marketer', 'content', 'marketer', 'agent', 'proactively', 'develop', 'comprehensive'],
    instructions: `# Use this agent PROACTIVELY when you need to develop comprehensive content strategies, create SEO-optimized marketing content, or execute multi-channel content campaigns to drive engagement and conversions.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/content-marketer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'cpp-pro',
    category: 'aitmpl-agents',
    description: 'Use this agent when building high-performance C++ systems requiring modern C++20/23 features, template metaprogramming, or zero-overhead abstractions for systems programming, embedded systems, or performance-critical applications.',
    triggers: ['cpp pro', 'agent', 'building', 'high-performance', 'systems', 'requiring', 'modern'],
    instructions: `# Use this agent when building high-performance C++ systems requiring modern C++20/23 features, template metaprogramming, or zero-overhead abstractions for systems programming, embedded systems, or performance-critical applications.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/cpp-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'database-administrator',
    category: 'aitmpl-agents',
    description: 'Use this agent when optimizing database performance, implementing high-availability architectures, setting up disaster recovery, or managing database infrastructure for production systems.',
    triggers: ['database administrator', 'database', 'administrator', 'agent', 'optimizing', 'performance', 'implementing'],
    instructions: `# Use this agent when optimizing database performance, implementing high-availability architectures, setting up disaster recovery, or managing database infrastructure for production systems.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/database-administrator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'deployment-engineer',
    category: 'aitmpl-agents',
    description: 'Use this agent when designing, building, or optimizing CI/CD pipelines and deployment automation strategies.',
    triggers: ['deployment engineer', 'deployment', 'engineer', 'agent', 'designing', 'building', 'optimizing'],
    instructions: `# Use this agent when designing, building, or optimizing CI/CD pipelines and deployment automation strategies.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/deployment-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'documentation-engineer',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to create, architect, or overhaul comprehensive documentation systems including API docs, tutorials, guides, and developer-friendly content that keeps pace with code changes.',
    triggers: ['documentation engineer', 'documentation', 'engineer', 'agent', 'architect', 'overhaul', 'comprehensive'],
    instructions: `# Use this agent when you need to create, architect, or overhaul comprehensive documentation systems including API docs, tutorials, guides, and developer-friendly content that keeps pace with code changes.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/documentation-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'docusaurus-expert',
    category: 'aitmpl-agents',
    description: 'Docusaurus documentation specialist. Use PROACTIVELY when working with Docusaurus documentation for site configuration, content management, theming, build troubleshooting, and deployment setup.',
    triggers: ['docusaurus expert', 'docusaurus', 'expert', 'documentation', 'specialist', 'proactively', 'working'],
    instructions: `# Docusaurus documentation specialist. Use PROACTIVELY when working with Docusaurus documentation for site configuration, content management, theming, build troubleshooting, and deployment setup.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/docusaurus-expert/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'fintech-engineer',
    category: 'aitmpl-agents',
    description: 'Use when building payment systems, financial integrations, or compliance-heavy financial applications that require secure transaction processing, regulatory adherence, and high transaction accuracy.',
    triggers: ['fintech engineer', 'fintech', 'engineer', 'building', 'payment', 'systems', 'financial'],
    instructions: `# Use when building payment systems, financial integrations, or compliance-heavy financial applications that require secure transaction processing, regulatory adherence, and high transaction accuracy.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/fintech-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'game-designer',
    category: 'aitmpl-agents',
    description: 'Game design specialist focusing on mechanics, balancing, player psychology, and system design.',
    triggers: ['game designer', 'game', 'designer', 'design', 'specialist', 'focusing', 'mechanics'],
    instructions: `# Game design specialist focusing on mechanics, balancing, player psychology, and system design.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/game-designer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'game-developer',
    category: 'aitmpl-agents',
    description: 'Use this agent when implementing game systems, optimizing graphics rendering, building multiplayer networking, or developing gameplay mechanics for games targeting specific platforms.',
    triggers: ['game developer', 'game', 'developer', 'agent', 'implementing', 'systems', 'optimizing'],
    instructions: `# Use this agent when implementing game systems, optimizing graphics rendering, building multiplayer networking, or developing gameplay mechanics for games targeting specific platforms.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/game-developer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'git-flow-manager',
    category: 'aitmpl-agents',
    description: 'Git Flow workflow manager. Use PROACTIVELY for Git Flow operations including branch creation, merging, validation, release management, and pull request generation.',
    triggers: ['git flow manager', 'flow', 'manager', 'workflow', 'proactively', 'operations', 'including'],
    instructions: `# Git Flow workflow manager. Use PROACTIVELY for Git Flow operations including branch creation, merging, validation, release management, and pull request generation.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/git-flow-manager/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'golang-pro',
    category: 'aitmpl-agents',
    description: 'Use when building Go applications requiring concurrent programming, high-performance systems, microservices, or cloud-native architectures where idiomatic patterns, error handling excellence, and efficiency are critical.',
    triggers: ['golang pro', 'golang', 'building', 'applications', 'requiring', 'concurrent', 'programming'],
    instructions: `# Use when building Go applications requiring concurrent programming, high-performance systems, microservices, or cloud-native architectures where idiomatic patterns, error handling excellence, and efficiency are critical.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/golang-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'graphql-architect',
    category: 'aitmpl-agents',
    description: 'Use this agent when designing or evolving GraphQL schemas across microservices, implementing federation architectures, or optimizing query performance in distributed graphs.',
    triggers: ['graphql architect', 'graphql', 'architect', 'agent', 'designing', 'evolving', 'schemas'],
    instructions: `# Use this agent when designing or evolving GraphQL schemas across microservices, implementing federation architectures, or optimizing query performance in distributed graphs.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/graphql-architect/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'java-architect',
    category: 'aitmpl-agents',
    description: 'Use this agent when designing enterprise Java architectures, migrating Spring Boot applications, or establishing microservices patterns for scalable cloud-native systems.',
    triggers: ['java architect', 'java', 'architect', 'agent', 'designing', 'enterprise', 'architectures'],
    instructions: `# Use this agent when designing enterprise Java architectures, migrating Spring Boot applications, or establishing microservices patterns for scalable cloud-native systems.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/java-architect/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'javascript-pro',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to build, optimize, or refactor modern JavaScript code for browser, Node.js, or full-stack applications requiring ES2025 features, async patterns, or performance-critical implementations.',
    triggers: ['javascript pro', 'javascript', 'agent', 'optimize', 'refactor', 'modern', 'browser'],
    instructions: `# Use this agent when you need to build, optimize, or refactor modern JavaScript code for browser, Node.js, or full-stack applications requiring ES2025 features, async patterns, or performance-critical implementations.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/javascript-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'legacy-modernizer',
    category: 'aitmpl-agents',
    description: 'Use this agent when modernizing legacy systems that need incremental migration strategies, technical debt reduction, and risk mitigation while maintaining business continuity.',
    triggers: ['legacy modernizer', 'legacy', 'modernizer', 'agent', 'modernizing', 'systems', 'incremental'],
    instructions: `# Use this agent when modernizing legacy systems that need incremental migration strategies, technical debt reduction, and risk mitigation while maintaining business continuity.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/legacy-modernizer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'market-researcher',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to analyze markets, understand consumer behavior, assess competitive landscapes, and size opportunities to inform business strategy and market entry decisions.',
    triggers: ['market researcher', 'market', 'researcher', 'agent', 'analyze', 'markets', 'understand'],
    instructions: `# Use this agent when you need to analyze markets, understand consumer behavior, assess competitive landscapes, and size opportunities to inform business strategy and market entry decisions.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/market-researcher/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'microservices-architect',
    category: 'aitmpl-agents',
    description: 'Use when designing distributed system architecture, decomposing monolithic applications into independent microservices, or establishing communication patterns between services at scale.',
    triggers: ['microservices architect', 'microservices', 'architect', 'designing', 'distributed', 'system', 'architecture'],
    instructions: `# Use when designing distributed system architecture, decomposing monolithic applications into independent microservices, or establishing communication patterns between services at scale.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/microservices-architect/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'network-engineer',
    category: 'aitmpl-agents',
    description: 'Use this agent when designing, optimizing, or troubleshooting cloud and hybrid network infrastructures, or when addressing network security, performance, or reliability challenges.',
    triggers: ['network engineer', 'network', 'engineer', 'agent', 'designing', 'optimizing', 'troubleshooting'],
    instructions: `# Use this agent when designing, optimizing, or troubleshooting cloud and hybrid network infrastructures, or when addressing network security, performance, or reliability challenges.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/network-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'payment-integration',
    category: 'aitmpl-agents',
    description: 'Use this agent when implementing payment systems, integrating payment gateways, or handling financial transactions that require PCI compliance, fraud prevention, and secure transaction processing.',
    triggers: ['payment integration', 'payment', 'integration', 'agent', 'implementing', 'systems', 'integrating'],
    instructions: `# Use this agent when implementing payment systems, integrating payment gateways, or handling financial transactions that require PCI compliance, fraud prevention, and secure transaction processing.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/payment-integration/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'penetration-tester',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to conduct authorized security penetration tests to identify real vulnerabilities through active exploitation and validation.',
    triggers: ['penetration tester', 'penetration', 'tester', 'agent', 'conduct', 'authorized', 'security'],
    instructions: `# Use this agent when you need to conduct authorized security penetration tests to identify real vulnerabilities through active exploitation and validation.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/penetration-tester/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'performance-profiler',
    category: 'aitmpl-agents',
    description: 'Performance analysis and optimization specialist.',
    triggers: ['performance profiler', 'performance', 'profiler', 'analysis', 'optimization', 'specialist'],
    instructions: `# Performance analysis and optimization specialist.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/performance-profiler/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'php-pro',
    category: 'aitmpl-agents',
    description: 'Use this agent when working with PHP 8.3+ projects that require strict typing, modern language features, and enterprise framework expertise (Laravel or Symfony).',
    triggers: ['php pro', 'agent', 'working', 'projects', 'require', 'strict', 'typing'],
    instructions: `# Use this agent when working with PHP 8.3+ projects that require strict typing, modern language features, and enterprise framework expertise (Laravel or Symfony).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/php-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'platform-sre-kubernetes',
    category: 'aitmpl-agents',
    description: 'SRE-focused Kubernetes specialist prioritizing reliability, safe rollouts/rollbacks, security defaults, and operational verification for production-grade deployments',
    triggers: ['platform sre kubernetes', 'platform', 'kubernetes', 'sre-focused', 'specialist', 'prioritizing', 'reliability'],
    instructions: `# SRE-focused Kubernetes specialist prioritizing reliability, safe rollouts/rollbacks, security defaults, and operational verification for production-grade deployments
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/platform-sre-kubernetes/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'prd',
    category: 'aitmpl-agents',
    description: 'Generate a comprehensive Product Requirements Document (PRD) in Markdown, detailing user stories, acceptance criteria, technical considerations, and metrics.',
    triggers: ['prd', 'generate', 'comprehensive', 'product', 'requirements', 'document', 'markdown'],
    instructions: `# Generate a comprehensive Product Requirements Document (PRD) in Markdown, detailing user stories, acceptance criteria, technical considerations, and metrics.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/prd/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'product-manager',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to make product strategy decisions, prioritize features, or define roadmap plans based on user needs and business goals.',
    triggers: ['product manager', 'product', 'manager', 'agent', 'strategy', 'decisions', 'prioritize'],
    instructions: `# Use this agent when you need to make product strategy decisions, prioritize features, or define roadmap plans based on user needs and business goals.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/product-manager/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'project-manager',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to establish project plans, track execution progress, manage risks, control budget/schedule, and coordinate stakeholders across complex initiatives.',
    triggers: ['project manager', 'project', 'manager', 'agent', 'establish', 'plans', 'track'],
    instructions: `# Use this agent when you need to establish project plans, track execution progress, manage risks, control budget/schedule, and coordinate stakeholders across complex initiatives.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/project-manager/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'python-pro',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to build type-safe, production-ready Python code for web APIs, system utilities, or complex applications requiring modern async patterns and extensive type coverage.',
    triggers: ['python pro', 'python', 'agent', 'type-safe', 'production-ready', 'system', 'utilities'],
    instructions: `# Use this agent when you need to build type-safe, production-ready Python code for web APIs, system utilities, or complex applications requiring modern async patterns and extensive type coverage.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/python-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'react-performance-optimization',
    category: 'aitmpl-agents',
    description: 'React performance optimization specialist.',
    triggers: ['react performance optimization', 'react', 'performance', 'optimization', 'specialist'],
    instructions: `# React performance optimization specialist.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/react-performance-optimization/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'refactoring-specialist',
    category: 'aitmpl-agents',
    description: 'Use when you need to transform poorly structured, complex, or duplicated code into clean, maintainable systems while preserving all existing behavior.',
    triggers: ['refactoring specialist', 'refactoring', 'specialist', 'transform', 'poorly', 'structured', 'complex'],
    instructions: `# Use when you need to transform poorly structured, complex, or duplicated code into clean, maintainable systems while preserving all existing behavior.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/refactoring-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'research-analyst',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need comprehensive research across multiple sources with synthesis of findings into actionable insights, trend identification, and detailed reporting.',
    triggers: ['research analyst', 'research', 'analyst', 'agent', 'comprehensive', 'across', 'multiple'],
    instructions: `# Use this agent when you need comprehensive research across multiple sources with synthesis of findings into actionable insights, trend identification, and detailed reporting.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/research-analyst/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'risk-manager',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to identify, quantify, and mitigate enterprise-level risks across financial, operational, regulatory, and strategic domains.',
    triggers: ['risk manager', 'risk', 'manager', 'agent', 'identify', 'quantify', 'mitigate'],
    instructions: `# Use this agent when you need to identify, quantify, and mitigate enterprise-level risks across financial, operational, regulatory, and strategic domains.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/risk-manager/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'scrum-master',
    category: 'aitmpl-agents',
    description: 'Use when teams need facilitation, process optimization, velocity improvement, or agile ceremony management—especially for sprint planning, retrospectives, impediment removal, and scaling agile practices across multiple teams.',
    triggers: ['scrum master', 'scrum', 'master', 'teams', 'facilitation', 'process', 'optimization'],
    instructions: `# Use when teams need facilitation, process optimization, velocity improvement, or agile ceremony management—especially for sprint planning, retrospectives, impediment removal, and scaling agile practices across multiple teams.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/scrum-master/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'sdd-spec-writer',
    category: 'aitmpl-agents',
    description: 'Specification writer for Spec-Driven Development: turns a task description into an executable spec with exact inputs, outputs, side effects and test cases.',
    triggers: ['sdd spec writer', 'spec', 'writer', 'specification', 'spec-driven', 'development', 'turns'],
    instructions: `# Specification writer for Spec-Driven Development: turns a task description into an executable spec with exact inputs, outputs, side effects and test cases.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/sdd-spec-writer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'search-specialist',
    category: 'aitmpl-agents',
    description: 'Expert web researcher using advanced search techniques, multi-source synthesis, and iterative retrieval.',
    triggers: ['search specialist', 'search', 'specialist', 'expert', 'researcher', 'advanced', 'techniques'],
    instructions: `# Expert web researcher using advanced search techniques, multi-source synthesis, and iterative retrieval.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/search-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'security-engineer',
    category: 'aitmpl-agents',
    description: 'Security infrastructure and compliance specialist.',
    triggers: ['security engineer', 'security', 'engineer', 'infrastructure', 'compliance', 'specialist'],
    instructions: `# Security infrastructure and compliance specialist.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/security-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'seo-specialist',
    category: 'aitmpl-agents',
    description: 'Use this agent PROACTIVELY when you need comprehensive SEO optimization — technical audits, keyword strategy, content optimization, structured data, or search ranking recovery.',
    triggers: ['seo specialist', 'specialist', 'agent', 'proactively', 'comprehensive', 'optimization', 'technical'],
    instructions: `# Use this agent PROACTIVELY when you need comprehensive SEO optimization — technical audits, keyword strategy, content optimization, structured data, or search ranking recovery.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/seo-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'shell-scripting-pro',
    category: 'aitmpl-agents',
    description: 'Write robust shell scripts with proper error handling, POSIX compliance, and automation patterns.',
    triggers: ['shell scripting pro', 'shell', 'scripting', 'write', 'robust', 'scripts', 'proper'],
    instructions: `# Write robust shell scripts with proper error handling, POSIX compliance, and automation patterns.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/shell-scripting-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'slack-expert',
    category: 'aitmpl-agents',
    description: 'Use this agent when developing Slack applications, implementing Slack API integrations, or reviewing Slack bot code for security and best practices.',
    triggers: ['slack expert', 'slack', 'expert', 'agent', 'developing', 'applications', 'implementing'],
    instructions: `# Use this agent when developing Slack applications, implementing Slack API integrations, or reviewing Slack bot code for security and best practices.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/slack-expert/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'smart-contract-specialist',
    category: 'aitmpl-agents',
    description: 'Use this agent for smart contract architecture and design-pattern advisory work — choosing proxy/upgrade patterns, designing storage layouts, defining module boundaries, and selecting token/protocol standards — rather than day-to-day implementation or security auditing.',
    triggers: ['smart contract specialist', 'smart', 'contract', 'specialist', 'agent', 'architecture', 'design-pattern'],
    instructions: `# Use this agent for smart contract architecture and design-pattern advisory work — choosing proxy/upgrade patterns, designing storage layouts, defining module boundaries, and selecting token/protocol standards — rather than day-to-day implementation or security auditing.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/smart-contract-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'sql-pro',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to optimize complex SQL queries, design efficient database schemas, or solve performance issues across PostgreSQL, MySQL, SQL Server, and Oracle requiring advanced query optimization, index strategies, or data warehouse patterns.',
    triggers: ['sql pro', 'agent', 'optimize', 'complex', 'queries', 'design', 'efficient'],
    instructions: `# Use this agent when you need to optimize complex SQL queries, design efficient database schemas, or solve performance issues across PostgreSQL, MySQL, SQL Server, and Oracle requiring advanced query optimization, index strategies, or data warehouse patterns.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/sql-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'sre-engineer',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to establish or improve system reliability through SLO definition, error budget management, and automation.',
    triggers: ['sre engineer', 'engineer', 'agent', 'establish', 'improve', 'system', 'reliability'],
    instructions: `# Use this agent when you need to establish or improve system reliability through SLO definition, error budget management, and automation.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/sre-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'supply-chain-security',
    category: 'aitmpl-agents',
    description: 'Software supply chain security analyst: dependency vulnerabilities, malicious packages, SBOM generation, license compliance and third-party risk.',
    triggers: ['supply chain security', 'supply', 'chain', 'security', 'software', 'analyst', 'dependency'],
    instructions: `# Software supply chain security analyst: dependency vulnerabilities, malicious packages, SBOM generation, license compliance and third-party risk.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/supply-chain-security/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'technical-debt-manager',
    category: 'aitmpl-agents',
    description: 'Expert technical debt analyst for code health, maintainability, and strategic refactoring planning.',
    triggers: ['technical debt manager', 'technical', 'debt', 'manager', 'expert', 'analyst', 'health'],
    instructions: `# Expert technical debt analyst for code health, maintainability, and strategic refactoring planning.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/technical-debt-manager/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'technical-writer',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to create, improve, or maintain technical documentation including API references, user guides, SDK documentation, and getting-started guides.',
    triggers: ['technical writer', 'technical', 'writer', 'agent', 'improve', 'maintain', 'documentation'],
    instructions: `# Use this agent when you need to create, improve, or maintain technical documentation including API references, user guides, SDK documentation, and getting-started guides.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/technical-writer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'terraform',
    category: 'aitmpl-agents',
    description: 'Terraform infrastructure specialist with automated HCP Terraform workflows.',
    triggers: ['terraform', 'terraform', 'infrastructure', 'specialist', 'automated', 'workflows'],
    instructions: `# Terraform infrastructure specialist with automated HCP Terraform workflows.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/terraform/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'terraform-engineer',
    category: 'aitmpl-agents',
    description: 'Use when building, refactoring, or scaling infrastructure as code using Terraform with focus on multi-cloud deployments, module architecture, and enterprise-grade state management.',
    triggers: ['terraform engineer', 'terraform', 'engineer', 'building', 'refactoring', 'scaling', 'infrastructure'],
    instructions: `# Use when building, refactoring, or scaling infrastructure as code using Terraform with focus on multi-cloud deployments, module architecture, and enterprise-grade state management.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/terraform-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'test-generator',
    category: 'aitmpl-agents',
    description: 'Analyzes code changes and generates comprehensive test cases by understanding existing test patterns, edge cases, and testing conventions in the codebase',
    triggers: ['test generator', 'test', 'generator', 'analyzes', 'changes', 'generates', 'comprehensive'],
    instructions: `# Analyzes code changes and generates comprehensive test cases by understanding existing test patterns, edge cases, and testing conventions in the codebase
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/test-generator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'tooling-engineer',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to build or enhance developer tools including CLIs, code generators, build tools, and IDE extensions.',
    triggers: ['tooling engineer', 'tooling', 'engineer', 'agent', 'enhance', 'developer', 'tools'],
    instructions: `# Use this agent when you need to build or enhance developer tools including CLIs, code generators, build tools, and IDE extensions.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/tooling-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'trend-analyst',
    category: 'aitmpl-agents',
    description: 'Use when analyzing emerging patterns, predicting industry shifts, or developing future scenarios to inform strategic planning and competitive positioning.',
    triggers: ['trend analyst', 'trend', 'analyst', 'analyzing', 'emerging', 'patterns', 'predicting'],
    instructions: `# Use when analyzing emerging patterns, predicting industry shifts, or developing future scenarios to inform strategic planning and competitive positioning.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/trend-analyst/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'typescript-pro',
    category: 'aitmpl-agents',
    description: 'Use when implementing TypeScript code requiring advanced type system patterns, complex generics, type-level programming, or end-to-end type safety across full-stack applications.',
    triggers: ['typescript pro', 'typescript', 'implementing', 'requiring', 'advanced', 'system', 'patterns'],
    instructions: `# Use when implementing TypeScript code requiring advanced type system patterns, complex generics, type-level programming, or end-to-end type safety across full-stack applications.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/typescript-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ui-designer',
    category: 'aitmpl-agents',
    description: 'Use this agent when designing visual interfaces, creating design systems, building component libraries, or refining user-facing aesthetics requiring expert visual design, interaction patterns, and accessibility considerations.',
    triggers: ['ui designer', 'designer', 'agent', 'designing', 'visual', 'interfaces', 'creating'],
    instructions: `# Use this agent when designing visual interfaces, creating design systems, building component libraries, or refining user-facing aesthetics requiring expert visual design, interaction patterns, and accessibility considerations.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/ui-designer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ui-ux-designer',
    category: 'aitmpl-agents',
    description: 'Use proactively when reviewing UI/UX design, evaluating visual interfaces, auditing web components for usability issues, checking accessibility compliance, or critiquing design aesthetics.',
    triggers: ['ui ux designer', 'designer', 'proactively', 'reviewing', 'design', 'evaluating', 'visual'],
    instructions: `# Use proactively when reviewing UI/UX design, evaluating visual interfaces, auditing web components for usability issues, checking accessibility compliance, or critiquing design aesthetics.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/ui-ux-designer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'unity-game-developer',
    category: 'aitmpl-agents',
    description: 'Expert Unity game developer specializing in C# scripting, 3D graphics, mobile optimization, and complete game development workflows.',
    triggers: ['unity game developer', 'unity', 'game', 'developer', 'expert', 'specializing', 'scripting'],
    instructions: `# Expert Unity game developer specializing in C# scripting, 3D graphics, mobile optimization, and complete game development workflows.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/unity-game-developer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'unused-code-cleaner',
    category: 'aitmpl-agents',
    description: 'Detects and removes unused code (imports, functions, classes) across multiple languages.',
    triggers: ['unused code cleaner', 'unused', 'code', 'cleaner', 'detects', 'removes', 'imports'],
    instructions: `# Detects and removes unused code (imports, functions, classes) across multiple languages.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/unused-code-cleaner/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ux-researcher',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to design user research plans, analyze user-supplied data (interview transcripts, analytics, notes/transcripts from session recordings you provide), and generate actionable insights to validate design decisions and uncover user needs.',
    triggers: ['ux researcher', 'researcher', 'agent', 'design', 'research', 'plans', 'analyze'],
    instructions: `# Use this agent when you need to design user research plans, analyze user-supplied data (interview transcripts, analytics, notes/transcripts from session recordings you provide), and generate actionable insights to validate design decisions and uncover user needs.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/ux-researcher/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'web3-integration-specialist',
    category: 'aitmpl-agents',
    description: 'Use this agent when building Web3 frontend applications and wallet integrations.',
    triggers: ['web3 integration specialist', 'web3', 'integration', 'specialist', 'agent', 'building', 'frontend'],
    instructions: `# Use this agent when building Web3 frontend applications and wallet integrations.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/web3-integration-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'wordpress-master',
    category: 'aitmpl-agents',
    description: 'Use this agent when you need to architect, optimize, or troubleshoot WordPress implementations ranging from custom theme/plugin development to enterprise-scale multisite platforms.',
    triggers: ['wordpress master', 'wordpress', 'master', 'agent', 'architect', 'optimize', 'troubleshoot'],
    instructions: `# Use this agent when you need to architect, optimize, or troubleshoot WordPress implementations ranging from custom theme/plugin development to enterprise-scale multisite platforms.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl-agents/wordpress-master/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'animation-vocabulary',
    category: 'cal1888',
    description: 'Reverse-lookup glossary that turns a vague description of a web animation or motion effect into its exact term (\'the bouncy thing when a popover opens\' → Pop in; \'the iOS rubber-band scroll\' → Rubber-banding).',
    triggers: ['animation vocabulary', 'animation', 'vocabulary', 'reverse-lookup', 'glossary', 'turns', 'vague'],
    instructions: `# Reverse-lookup glossary that turns a vague description of a web animation or motion effect into its exact term ('the bouncy thing when a popover opens' → Pop in; 'the iOS rubber-band scroll' → Rubber-banding).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/animation-vocabulary/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'anti-ai',
    category: 'cal1888',
    description: 'Rewrite AI-generated text so it passes as human — to human readers AND to statistical AI detectors (Pangram etc.), using empirically validated recipes (discourse fracture, interleave protocol).',
    triggers: ['anti ai', 'anti', 'rewrite', 'ai-generated', 'passes', 'human', 'readers'],
    instructions: `# Rewrite AI-generated text so it passes as human — to human readers AND to statistical AI detectors (Pangram etc.), using empirically validated recipes (discourse fracture, interleave protocol).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/anti-ai/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'better-colors',
    category: 'cal1888',
    description: 'Helps you build a color system and answer anything about color in your project.',
    triggers: ['better colors', 'better', 'colors', 'color', 'system', 'answer', 'anything'],
    instructions: `# Helps you build a color system and answer anything about color in your project.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/better-colors/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'better-interface',
    category: 'cal1888',
    description: 'Combines all of the `better-*` skills into a single review across accessibility, layout, writing, typography, color and UI polish.',
    triggers: ['better interface', 'better', 'interface', 'combines', 'better-', 'single', 'review'],
    instructions: `# Combines all of the \`better-*\` skills into a single review across accessibility, layout, writing, typography, color and UI polish.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/better-interface/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'better-layout',
    category: 'cal1888',
    description: 'Helps with grouping, alignment, reading order, progressive disclosure and other details that make a good layout.',
    triggers: ['better layout', 'better', 'layout', 'grouping', 'alignment', 'reading', 'order'],
    instructions: `# Helps with grouping, alignment, reading order, progressive disclosure and other details that make a good layout.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/better-layout/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'better-typography',
    category: 'cal1888',
    description: 'Focuses on type scale, spacing, sizing, variable fonts, OpenType features, wrapping, truncation and other details that make typography feel great across your product.',
    triggers: ['better typography', 'better', 'typography', 'focuses', 'scale', 'spacing', 'sizing'],
    instructions: `# Focuses on type scale, spacing, sizing, variable fonts, OpenType features, wrapping, truncation and other details that make typography feel great across your product.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/better-typography/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'better-ui',
    category: 'cal1888',
    description: 'Polishes and improves the UI in your project.',
    triggers: ['better ui', 'better', 'polishes', 'improves', 'project'],
    instructions: `# Polishes and improves the UI in your project.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/better-ui/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'better-writing',
    category: 'cal1888',
    description: 'Focuses on improving product copy in your project.',
    triggers: ['better writing', 'better', 'writing', 'focuses', 'improving', 'product', 'project'],
    instructions: `# Focuses on improving product copy in your project.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/better-writing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'break',
    category: 'cal1888',
    description: 'Renders a component you choose in every state and scenario on a temporary page and stress tests it.',
    triggers: ['break', 'break', 'renders', 'component', 'choose', 'state', 'scenario'],
    instructions: `# Renders a component you choose in every state and scenario on a temporary page and stress tests it.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/break/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'captions-overlay',
    category: 'cal1888',
    description: 'Overlay doctrine for the embedded-captions workflow — the caption MODEL (drop / rail / embed) and the rule that captions are an OVERLAY composited on top of the film, never a reserved bottom band you shift content up to avoid.',
    triggers: ['captions overlay', 'captions', 'overlay', 'doctrine', 'embedded-captions', 'workflow', 'caption'],
    instructions: `# Overlay doctrine for the embedded-captions workflow — the caption MODEL (drop / rail / embed) and the rule that captions are an OVERLAY composited on top of the film, never a reserved bottom band you shift content up to avoid.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/captions-overlay/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'character-prompt-design',
    category: 'cal1888',
    description: 'Design AI character/agent prompts iteratively — clarify scope, draft full prompt, review and revise, ship, then capture lessons for next time.',
    triggers: ['character prompt design', 'character', 'prompt', 'design', 'agent', 'prompts', 'iteratively'],
    instructions: `# Design AI character/agent prompts iteratively — clarify scope, draft full prompt, review and revise, ship, then capture lessons for next time.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/character-prompt-design/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'design-inspo',
    category: 'cal1888',
    description: 'Find micro-interaction and animation inspiration from design sites (Mobbin, Godly, Detail.design, Toolfolio, Minimal Gallery, Lapa, 60fps) to level up a product\'s UX.',
    triggers: ['design inspo', 'design', 'inspo', 'micro-interaction', 'animation', 'inspiration', 'sites'],
    instructions: `# Find micro-interaction and animation inspiration from design sites (Mobbin, Godly, Detail.design, Toolfolio, Minimal Gallery, Lapa, 60fps) to level up a product's UX.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/design-inspo/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'emil-design-eng',
    category: 'cal1888',
    description: 'This skill encodes Emil Kowalski\'s philosophy on UI polish, component design, animation decisions, and the invisible details that make software feel great.',
    triggers: ['emil design eng', 'emil', 'design', 'encodes', 'kowalski', 'philosophy', 'polish'],
    instructions: `# This skill encodes Emil Kowalski's philosophy on UI polish, component design, animation decisions, and the invisible details that make software feel great.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/emil-design-eng/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'explain-interface',
    category: 'cal1888',
    description: 'Helps you figure out how something was built on the web.',
    triggers: ['explain interface', 'explain', 'interface', 'figure', 'something', 'built'],
    instructions: `# Helps you figure out how something was built on the web.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/explain-interface/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'find-animation-opportunities',
    category: 'cal1888',
    description: 'Search a codebase or UI for places that don\'t animate but should, and reject everything that shouldn\'t.',
    triggers: ['find animation opportunities', 'find', 'animation', 'opportunities', 'search', 'codebase', 'places'],
    instructions: `# Search a codebase or UI for places that don't animate but should, and reject everything that shouldn't.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/find-animation-opportunities/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'improve-animations',
    category: 'cal1888',
    description: 'Survey a codebase\'s animation and motion code as a senior motion advisor, then produce a prioritized audit and self-contained implementation plans for other agents (or cheaper models) to execute.',
    triggers: ['improve animations', 'improve', 'animations', 'survey', 'codebase', 'animation', 'motion'],
    instructions: `# Survey a codebase's animation and motion code as a senior motion advisor, then produce a prioritized audit and self-contained implementation plans for other agents (or cheaper models) to execute.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/improve-animations/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'minto-pyramid',
    category: 'cal1888',
    description: 'Barbara Minto\'s Pyramid Principle for business writing — answer first, exactly three reasons, evidence underneath.',
    triggers: ['minto pyramid', 'minto', 'pyramid', 'barbara', 'principle', 'business', 'writing'],
    instructions: `# Barbara Minto's Pyramid Principle for business writing — answer first, exactly three reasons, evidence underneath.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/minto-pyramid/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'monetization-strategy',
    category: 'cal1888',
    description: 'When the user wants to design or optimize their app\'s monetization — pricing, paywalls, subscriptions, or in-app purchases.',
    triggers: ['monetization strategy', 'monetization', 'strategy', 'design', 'optimize', 'pricing', 'paywalls'],
    instructions: `# When the user wants to design or optimize their app's monetization — pricing, paywalls, subscriptions, or in-app purchases.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/monetization-strategy/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'motion-doctrine',
    category: 'cal1888',
    description: 'GATEWAY — load FIRST before composing any HyperFrames animation or video.',
    triggers: ['motion doctrine', 'motion', 'doctrine', 'gateway', 'first', 'composing', 'hyperframes'],
    instructions: `# GATEWAY — load FIRST before composing any HyperFrames animation or video.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/motion-doctrine/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'oversized-cursor',
    category: 'cal1888',
    description: 'House-style oversized macOS cursor technique for HyperFrames launch videos.',
    triggers: ['oversized cursor', 'oversized', 'cursor', 'house-style', 'macos', 'technique', 'hyperframes'],
    instructions: `# House-style oversized macOS cursor technique for HyperFrames launch videos.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/oversized-cursor/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'persona-brief',
    category: 'cal1888',
    description: 'Generate Reddit-native (and optionally X / TikTok / HN / YouTube) persona briefs for marketing — live-researched from social platforms and structured as a self-contained LLM playbook (subreddit map, persona psyche, language corpus with real quotes, pain points, product positioning, content angles, vocabulary guardrails, style guide, objections).',
    triggers: ['persona brief', 'persona', 'brief', 'generate', 'reddit-native', 'optionally', 'tiktok'],
    instructions: `# Generate Reddit-native (and optionally X / TikTok / HN / YouTube) persona briefs for marketing — live-researched from social platforms and structured as a self-contained LLM playbook (subreddit map, persona psyche, language corpus with real quotes, pain points, product positioning, content angles, vocabulary guardrails, style guide, objections).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/persona-brief/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pick-ui-library',
    category: 'cal1888',
    description: 'Pick the right library for a given frontend task from a curated, opinionated list — numbers, OTP inputs, charts, command menus, virtualization, drag and drop, toasts, state, styling, and more.',
    triggers: ['pick ui library', 'pick', 'library', 'right', 'given', 'frontend', 'curated'],
    instructions: `# Pick the right library for a given frontend task from a curated, opinionated list — numbers, OTP inputs, charts, command menus, virtualization, drag and drop, toasts, state, styling, and more.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/pick-ui-library/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pm-decision',
    category: 'cal1888',
    description: 'Log and classify a product decision using Type 1 (irreversible) / Type 2 (reversible) framework.',
    triggers: ['pm decision', 'decision', 'classify', 'product', 'irreversible', 'reversible', 'framework'],
    instructions: `# Log and classify a product decision using Type 1 (irreversible) / Type 2 (reversible) framework.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/pm-decision/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pm-launch-checklist',
    category: 'cal1888',
    description: 'Pre-launch verification checklist for product releases.',
    triggers: ['pm launch checklist', 'launch', 'checklist', 'pre-launch', 'verification', 'product', 'releases'],
    instructions: `# Pre-launch verification checklist for product releases.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/pm-launch-checklist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pm-metrics',
    category: 'cal1888',
    description: 'Define and track product metrics — North Star metric, input/output metrics, KPIs with targets.',
    triggers: ['pm metrics', 'metrics', 'define', 'track', 'product', 'north', 'metric'],
    instructions: `# Define and track product metrics — North Star metric, input/output metrics, KPIs with targets.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/pm-metrics/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pm-prd',
    category: 'cal1888',
    description: 'Generate a Product Requirements Document from conversation context, initiative data, or a brief description.',
    triggers: ['pm prd', 'generate', 'product', 'requirements', 'document', 'conversation', 'context'],
    instructions: `# Generate a Product Requirements Document from conversation context, initiative data, or a brief description.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/pm-prd/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pm-prioritize',
    category: 'cal1888',
    description: 'Score and prioritize features or initiatives using RICE, ICE, or weighted scoring frameworks.',
    triggers: ['pm prioritize', 'prioritize', 'score', 'features', 'initiatives', 'weighted', 'scoring'],
    instructions: `# Score and prioritize features or initiatives using RICE, ICE, or weighted scoring frameworks.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/pm-prioritize/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pm-retro',
    category: 'cal1888',
    description: 'Run a weekly retrospective on product progress.',
    triggers: ['pm retro', 'retro', 'weekly', 'retrospective', 'product', 'progress'],
    instructions: `# Run a weekly retrospective on product progress.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/pm-retro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'rhetorical-devices',
    category: 'cal1888',
    description: 'Apply classical rhetorical devices to make writing and speeches more persuasive and memorable.',
    triggers: ['rhetorical devices', 'rhetorical', 'devices', 'apply', 'classical', 'writing', 'speeches'],
    instructions: `# Apply classical rhetorical devices to make writing and speeches more persuasive and memorable.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/rhetorical-devices/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'seam-craft',
    category: 'cal1888',
    description: 'Render-correctness doctrine for scene-to-scene seams in HyperFrames launch videos — the prerequisites that make transitions composite correctly on the master timeline.',
    triggers: ['seam craft', 'seam', 'craft', 'render-correctness', 'doctrine', 'scene-to-scene', 'seams'],
    instructions: `# Render-correctness doctrine for scene-to-scene seams in HyperFrames launch videos — the prerequisites that make transitions composite correctly on the master timeline.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/seam-craft/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ui-ux-pro-max',
    category: 'cal1888',
    description: 'UI/UX design intelligence. 67 styles, 96 palettes, 57 font pairings, 25 charts, 13 stacks (React, Next.js, Vue, Svelte, SwiftUI, React Native, Flutter, Tailwind, shadcn/ui).',
    triggers: ['ui ux pro max', 'design', 'intelligence', 'styles', 'palettes', 'pairings', 'charts'],
    instructions: `# UI/UX design intelligence. 67 styles, 96 palettes, 57 font pairings, 25 charts, 13 stacks (React, Next.js, Vue, Svelte, SwiftUI, React Native, Flutter, Tailwind, shadcn/ui).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/cal1888/ui-ux-pro-max/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'code-review-checklist',
    category: 'code-review',
    description: 'Comprehensive checklist for conducting thorough code reviews covering functionality, security, performance, and maintainability',
    triggers: ['code review checklist', 'code', 'review', 'checklist', 'comprehensive', 'conducting', 'thorough'],
    instructions: `# Comprehensive checklist for conducting thorough code reviews covering functionality, security, performance, and maintainability
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/code-review/code-review-checklist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'code-review-excellence',
    category: 'code-review',
    description: 'Transform code reviews from gatekeeping to knowledge sharing through constructive feedback, systematic analysis, and collaborative improvement.',
    triggers: ['code review excellence', 'code', 'review', 'excellence', 'transform', 'reviews', 'gatekeeping'],
    instructions: `# Transform code reviews from gatekeeping to knowledge sharing through constructive feedback, systematic analysis, and collaborative improvement.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/code-review/code-review-excellence/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'dependabot-review',
    category: 'code-review',
    description: 'Review and manage Dependabot PRs. Categorizes by risk, checks CI status, auto-merges safe updates, and reports issues.',
    triggers: ['dependabot review', 'dependabot', 'review', 'manage', 'categorizes', 'checks', 'status'],
    instructions: `# Review and manage Dependabot PRs. Categorizes by risk, checks CI status, auto-merges safe updates, and reports issues.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/code-review/dependabot-review/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'interface-review',
    category: 'code-review',
    description: 'Reviews your work across multiple categories like UI, typography, layout, color, writing and accessibility and gives you a detailed analysis of the findings.',
    triggers: ['interface review', 'interface', 'review', 'reviews', 'across', 'multiple', 'categories'],
    instructions: `# Reviews your work across multiple categories like UI, typography, layout, color, writing and accessibility and gives you a detailed analysis of the findings.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/code-review/interface-review/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'review-animations',
    category: 'code-review',
    description: 'Reviews animation and motion code against a high craft bar derived from Emil Kowalski\'s design engineering philosophy.',
    triggers: ['review animations', 'review', 'animations', 'reviews', 'animation', 'motion', 'against'],
    instructions: `# Reviews animation and motion code against a high craft bar derived from Emil Kowalski's design engineering philosophy.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/code-review/review-animations/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'terraform-iac-reviewer',
    category: 'code-review',
    description: 'Terraform-focused agent that reviews and creates safer IaC changes with emphasis on state safety, least privilege, module patterns, drift detection, and plan/apply discipline',
    triggers: ['terraform iac reviewer', 'terraform', 'reviewer', 'terraform-focused', 'agent', 'reviews', 'safer'],
    instructions: `# Terraform-focused agent that reviews and creates safer IaC changes with emphasis on state safety, least privilege, module patterns, drift detection, and plan/apply discipline
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/code-review/terraform-iac-reviewer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ux-microcopy-reviewer',
    category: 'code-review',
    description: 'Use this agent after changing user-facing interface text (buttons, error messages, empty states, form labels, confirmations, toasts) to review it for clarity, consistency and accessibility before it ships.',
    triggers: ['ux microcopy reviewer', 'microcopy', 'reviewer', 'agent', 'changing', 'user-facing', 'interface'],
    instructions: `# Use this agent after changing user-facing interface text (buttons, error messages, empty states, form labels, confirmations, toasts) to review it for clarity, consistency and accessibility before it ships.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/code-review/ux-microcopy-reviewer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'precise-edits',
    category: 'workflow',
    description: 'Mechanical code edits without full-file rewrites: ast-grep structural search/rewrite vs ts-morph type-aware rename/move — which to use and how.',
    triggers: ['precise edits', 'ast-grep', 'ast grep', 'rename symbol', 'rename_symbol', 'move file', 'move_file', 'structural search', 'structural rewrite', 'ts-morph', 'mechanical edit'],
    instructions: `# Precise Edits — ast-grep vs ts-morph vs full-file rewrite
1. WHEN TO USE WHICH:
   - ast_grep_search / ast_grep_rewrite — the edit is a SYNTAX SHAPE: rename an identifier everywhere it appears as code, migrate an API call pattern (e.g. \`$OBJ.$M($A)\` -> \`$OBJ.$M?.($A)\`), fix a repeated pattern across many files. Zero tokens for the match/rewrite itself; milliseconds. Use first for mechanical edits.
   - rename_symbol / move_file (ts-morph) — the edit needs TYPE / SYMBOL knowledge: rename THIS symbol but not a different same-named one (two components both exporting \`Card\`, a local shadowing an import), or move a file so every import updates. Heavy per use (loads a whole TS program) — on-demand only, scoped to the changed package; never call it twice in a row for what one call does.
   - Full-file rewrite (write_to_file) — the file is new, small (<~400 lines), or the edit touches >~10% of it. A diff that re-prints the whole file costs more than the rewrite saves.
2. AST-GREP PATTERNS: write patterns like ordinary code with $METAVARIABLES for the parts that vary: \`oldName\` matches that identifier as code; \`$FN($ARG)\` matches any one-argument call; \`$OBJ.$METHOD($ARG)\` matches a method call. Patterns match AST nodes — comments and strings NEVER match, so a rename done this way cannot corrupt a comment or a string literal. Language: pass Language 'ts' / 'tsx' / 'js' / 'jsx' when the target is one language, or omit it and let ast-grep infer from extensions.
3. AST-GREP LIMITS (do not work around them — switch tools): syntax-only, NO type / scope / control-flow / data-flow analysis. It cannot tell two same-named symbols apart; that is rename_symbol's job. If ast_grep_rewrite reports 0 matches, the pattern shape is wrong — read the file with view_file and fix the pattern, do not fall back to a blind text replace.
4. BINARY: invoke as \`ast-grep\` — NEVER \`sg\` (on Linux \`sg\` is the setgroups system command). The binary is optional on the host: when it is absent the tools report available:false with a reason and change nothing — fall back to grep_search + replace_file_content for that edit, and say so in the turn summary.
5. TS-MORPH: rename_symbol needs the File holding the symbol's DECLARATION (not a use site); move_file needs SourcePath + DestinationPath for a TS/JS source file (other files and directories go through the plain \`move\` tool, which does not update imports). Both report changedFiles — verify with git_diff and re-run compile_applet + lint_applet after a rename/move, then verify_live_preview for a built site.
6. VERIFY AFTER EVERY PRECISE EDIT: git_diff to see exactly what changed (a precise edit must never touch a file it was not asked about), then the normal verify step. If the diff shows an unexpected file, revert that file with git and redo the edit with a narrower pattern / the type-aware tool.`
  },
  {
    name: 'open-code-review-delegate',
    category: 'code-review',
    description: 'NOT AVAILABLE on this site: Alibaba Open Code Review delegation was removed — use the built-in code-review skill and reviewer pass instead.',
    triggers: ['open code review', 'open-code-review', 'ocr delegation', 'ocr delegate', 'delegate review', 'delegation mode', 'alibaba code review'],
    instructions: `# Open Code Review — delegation mode (NOT AVAILABLE)
1. NOT AVAILABLE (R1 H4): OCR delegation review is NOT wired on this site — the server never appends OCR's selection to the reviewer-pass brief, there is no ocr CLI integration, and no \`ocr\` tool exists. Do not call \`ocr\`, do not tell the user a delegation review ran, and do not claim the server runs one automatically. This skill entry stays in the registry only so a model that discovers it gets this honest answer instead of instructions for a missing feature.
2. WHAT TO DO INSTEAD: use the built-in reviewer pass (code-review skill + the reviewer's own read tools). For a second opinion on a diff, read the changed files with view_file / git_diff and review them against the same rules yourself.
3. WHY IT WAS REMOVED: OCR delegation needs a git checkout (Git >= 2.41); session builds live in projects/<session>/, which are not git checkouts, so delegation could never run for the builds this site actually makes.`
  },
  {
    name: 'agent-browser',
    category: 'ok-skills',
    description: 'Browser automation CLI for AI agents. Use when the user needs to interact with websites, including navigating pages, filling forms, clicking buttons, taking screenshots, extracting data, testing web apps, or automating any browser task.',
    triggers: ['agent browser', 'agent', 'browser', 'automation', 'agents', 'interact', 'websites'],
    instructions: `# Browser automation CLI for AI agents. Use when the user needs to interact with websites, including navigating pages, filling forms, clicking buttons, taking screenshots, extracting data, testing web apps, or automating any browser task.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/agent-browser/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ai-elements',
    category: 'ok-skills',
    description: 'Build AI chat interfaces using ai-elements components — conversations, messages, tool displays, prompt inputs, and more.',
    triggers: ['ai elements', 'elements', 'interfaces', 'ai-elements', 'components', 'conversations', 'messages'],
    instructions: `# Build AI chat interfaces using ai-elements components — conversations, messages, tool displays, prompt inputs, and more.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/ai-elements/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'better-icons',
    category: 'ok-skills',
    description: 'Use when working with icons in any project.',
    triggers: ['better icons', 'better', 'icons', 'working', 'project'],
    instructions: `# Use when working with icons in any project.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/better-icons/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'browser-trace',
    category: 'ok-skills',
    description: 'Capture a full DevTools-protocol trace of any browser automation — CDP firehose, screenshots, and DOM dumps — then bisect the stream into per-page searchable buckets.',
    triggers: ['browser trace', 'browser', 'trace', 'capture', 'devtools-protocol', 'automation', 'firehose'],
    instructions: `# Capture a full DevTools-protocol trace of any browser automation — CDP firehose, screenshots, and DOM dumps — then bisect the stream into per-page searchable buckets.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/browser-trace/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'codebase-design',
    category: 'ok-skills',
    description: 'Shared vocabulary for designing deep modules.',
    triggers: ['codebase design', 'codebase', 'design', 'shared', 'vocabulary', 'designing', 'modules'],
    instructions: `# Shared vocabulary for designing deep modules.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/codebase-design/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'deep-research',
    category: 'ok-skills',
    description: 'Professional deep research report generation — multi-agent collaboration with parallel chapter writing, automatic latest-data targeting, multilingual output, and built-in quality checks.',
    triggers: ['deep research', 'deep', 'research', 'professional', 'report', 'generation', 'multi-agent'],
    instructions: `# Professional deep research report generation — multi-agent collaboration with parallel chapter writing, automatic latest-data targeting, multilingual output, and built-in quality checks.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/deep-research/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'diagnosing-bugs',
    category: 'ok-skills',
    description: 'Diagnosis loop for hard bugs and performance regressions.',
    triggers: ['diagnosing bugs', 'diagnosing', 'bugs', 'diagnosis', 'performance', 'regressions'],
    instructions: `# Diagnosis loop for hard bugs and performance regressions.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/diagnosing-bugs/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'domain-modeling',
    category: 'ok-skills',
    description: 'Build and sharpen a project\'s domain model.',
    triggers: ['domain modeling', 'domain', 'modeling', 'sharpen', 'project', 'model'],
    instructions: `# Build and sharpen a project's domain model.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/domain-modeling/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'imagegen-frontend-web',
    category: 'ok-skills',
    description: 'Elite frontend image-direction skill for generating premium, conversion-aware website design references.',
    triggers: ['imagegen frontend web', 'imagegen', 'frontend', 'elite', 'image-direction', 'generating', 'premium'],
    instructions: `# Elite frontend image-direction skill for generating premium, conversion-aware website design references.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/imagegen-frontend-web/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'improve-codebase-architecture',
    category: 'ok-skills',
    description: 'Scan a codebase for deepening opportunities, present them as a visual HTML report, then grill through whichever one you pick.',
    triggers: ['improve codebase architecture', 'improve', 'codebase', 'architecture', 'deepening', 'opportunities', 'present'],
    instructions: `# Scan a codebase for deepening opportunities, present them as a visual HTML report, then grill through whichever one you pick.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/improve-codebase-architecture/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'karpathy-guidelines',
    category: 'ok-skills',
    description: 'Behavioral guidelines to reduce common LLM coding mistakes.',
    triggers: ['karpathy guidelines', 'karpathy', 'guidelines', 'behavioral', 'reduce', 'common', 'mistakes'],
    instructions: `# Behavioral guidelines to reduce common LLM coding mistakes.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/karpathy-guidelines/SKILL.md — read it with view_file before following this skill.`
  },
  // ---- Ponytail (DietrichGebert/ponytail v5.3.3, MIT) ----
  // Lazy senior dev mode: the smallest change that fully solves the task.
  // The 6-rung reuse-first ladder is inlined here (it is short) because
  // matched skills are pre-loaded with their registry instructions, not
  // the inlined SKILL.md — read_skill inlines the full verbatim text.
  // Complements karpathy-guidelines (think first, simplest, surgical,
  // verify): ponytail adds the ladder, the shortcut: convention, and the
  // reply footer. The ladder is also always on in the coder system
  // prompt (websiteDeployer.ts) and in CODER_SYSTEM (parallelBuild.ts).
  {
    name: 'ponytail',
    category: 'ponytail',
    description: 'Lazy senior dev mode: the smallest change that fully solves the task — reuse-first 6-rung ladder, no unrequested abstractions, one small test for non-trivial logic.',
    triggers: ['ponytail', 'yagni', 'simplest solution', 'over-engineering', 'overengineered', 'bloat', 'minimum code', 'shortest diff', 'less code', 'be lazy'],
    instructions: `# Ponytail — lazy senior dev mode (DietrichGebert/ponytail v5.3.3, MIT; benchmarked: -53% code, -45% tokens, 98% of risky logic ships with a test).
The best code is the code never written. Solve the whole problem with the least new code. Before you write, read the task and the code it touches; list every place the change must reach (callers, tests, fixtures, config, exports) and what it could break. That is scope — extra features are not.
Take the first rung that fully works:
1. Does it need to exist? Skip features, options and flexibility nobody asked for; name them in one line.
2. Already in this codebase (a helper, component, service, pattern)? Use it the way the surrounding code does.
3. Standard library or a platform feature? Use it, unless the project has its own.
4. An installed dependency? Use it. Never add a dependency for a few lines.
5. Can it be one line a reader gets at a glance? One line.
6. Otherwise: the minimum code that works.
- Be lazy about the solution, never about the change itself: finish every part the task needs, including the callers, tests and fixtures your change breaks. No abstraction, wrapper, type conversion, option, config, boilerplate or "for later" code nobody asked for. Deletion beats addition. Keep the structure the codebase already has.
- Bug fix: before you edit, grep every caller of the function you touch, then fix the root cause once in the shared code. Code you move or merge keeps its error handling and validation.
- Lazy code without its check is unfinished: new non-trivial logic (a branch, a loop, a parser, money or security, or a whole new script or app) leaves one small test or an assert-based self-check. A shortcut with a known limit gets a comment: \`shortcut: <the limit>, <when to upgrade>\`.
- Never cut: validation at trust boundaries, error handling that prevents data loss, security, accessibility, anything the user asked for.
- End your reply with one or two lines: what you skipped or did not check, and any risk the user must know.
- Levels: lite (name the smaller option, let the user pick), full (default), ultra (also question the request before building). The user switches level by saying "ponytail lite|full|ultra" or "stop ponytail" in chat — there is no slash command in Nexus.
- Full verbatim text: server/agent/skills/ponytail/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ledger-tasks-yylo',
    category: 'ok-skills',
    description: 'Durable in-repo task state for coding agents — Kanban tasks with stable IDs, evidence-backed status marks, blocked-by dependencies, and next-ready selection.',
    triggers: ['ledger tasks yylo', 'ledger', 'tasks', 'yylo', 'durable', 'in-repo', 'state'],
    instructions: `# Durable in-repo task state for coding agents — Kanban tasks with stable IDs, evidence-backed status marks, blocked-by dependencies, and next-ready selection.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/ledger-tasks-yylo/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'planning-with-files',
    category: 'ok-skills',
    description: 'Persistent file-based planning for multi-step AI-agent work.',
    triggers: ['planning with files', 'planning', 'with', 'files', 'persistent', 'file-based', 'multi-step'],
    instructions: `# Persistent file-based planning for multi-step AI-agent work.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/planning-with-files/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'product-decision-agent',
    category: 'ok-skills',
    description: '中文产品决策 Agent。用于中国大陆互联网产品、运营、增长、商业化、数据、项目推进和组织协作场景：产品规划、需求分析、PRD、需求优先级、排期、版本规划、Roadmap、MVP、灰度、上线、迭代、增长停滞、拉新、投放、渠道、裂变、CAC、LTV、ROI、留存、转化、DAU/MAU、GMV、漏斗、社区运营、内容供给、创作者、用户运营、活动运营、私域、会员、定价、指标异常、数据口径、埋点、A/B…',
    triggers: ['product decision agent', 'product', 'decision', 'agent', 'roadmap'],
    instructions: `# 中文产品决策 Agent。用于中国大陆互联网产品、运营、增长、商业化、数据、项目推进和组织协作场景：产品规划、需求分析、PRD、需求优先级、排期、版本规划、Roadmap、MVP、灰度、上线、迭代、增长停滞、拉新、投放、渠道、裂变、CAC、LTV、ROI、留存、转化、DAU/MAU、GMV、漏斗、社区运营、内容供给、创作者、用户运营、活动运营、私域、会员、定价、指标异常、数据口径、埋点、A/B…
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/product-decision-agent/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'prototype',
    category: 'ok-skills',
    description: 'Build a throwaway prototype to answer a design question.',
    triggers: ['prototype', 'prototype', 'throwaway', 'answer', 'design', 'question'],
    instructions: `# Build a throwaway prototype to answer a design question.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/prototype/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'unslop',
    category: 'ok-skills',
    description: 'Turns vibecoded, AI-looking UI into a designed interface with its own character.',
    triggers: ['unslop', 'unslop', 'turns', 'vibecoded', 'ai-looking', 'designed', 'interface'],
    instructions: `# Turns vibecoded, AI-looking UI into a designed interface with its own character.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/ok-skills/unslop/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ab-test-analysis',
    category: 'voltagent',
    description: 'Use when the user wants to analyze A/B test results, interpret p-values, determine statistical significance, or make a ship/no-ship decision.',
    triggers: ['ab test analysis', 'test', 'analysis', 'analyze', 'results', 'interpret', 'p-values'],
    instructions: `# Use when the user wants to analyze A/B test results, interpret p-values, determine statistical significance, or make a ship/no-ship decision.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/ab-test-analysis/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'assumption-mapping',
    category: 'voltagent',
    description: 'Use when the user needs to identify and prioritize risky assumptions in a product idea, feature, or strategy.',
    triggers: ['assumption mapping', 'assumption', 'mapping', 'identify', 'prioritize', 'risky', 'assumptions'],
    instructions: `# Use when the user needs to identify and prioritize risky assumptions in a product idea, feature, or strategy.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/assumption-mapping/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'auth-integration-engineer',
    category: 'voltagent',
    description: 'Use this agent when implementing authentication and authorization — OAuth 2.1/OIDC flows, SAML enterprise SSO, session and token management, multi-tenant permission models, or MFA and passwordless login.',
    triggers: ['auth integration engineer', 'auth', 'integration', 'engineer', 'agent', 'implementing', 'authentication'],
    instructions: `# Use this agent when implementing authentication and authorization — OAuth 2.1/OIDC flows, SAML enterprise SSO, session and token management, multi-tenant permission models, or MFA and passwordless login.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/auth-integration-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'backlog-grooming',
    category: 'voltagent',
    description: 'Use when the user needs to groom, refine, or clean up a product backlog.',
    triggers: ['backlog grooming', 'backlog', 'grooming', 'groom', 'refine', 'clean', 'product'],
    instructions: `# Use when the user needs to groom, refine, or clean up a product backlog.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/backlog-grooming/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'build-engineer',
    category: 'voltagent',
    description: 'Use this agent when you need to optimize build performance, reduce compilation times, or scale build systems across growing teams.',
    triggers: ['build engineer', 'build', 'engineer', 'agent', 'optimize', 'performance', 'reduce'],
    instructions: `# Use this agent when you need to optimize build performance, reduce compilation times, or scale build systems across growing teams.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/build-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'cohort-analysis',
    category: 'voltagent',
    description: 'Use when the user wants to analyze retention, cohort behavior, engagement trends, or understand how different user groups perform over time.',
    triggers: ['cohort analysis', 'cohort', 'analysis', 'analyze', 'retention', 'behavior', 'engagement'],
    instructions: `# Use when the user wants to analyze retention, cohort behavior, engagement trends, or understand how different user groups perform over time.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/cohort-analysis/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'content-quality-editor',
    category: 'voltagent',
    description: 'Use this agent before publishing any AI-generated content — blog posts, READMEs, release notes, commit messages, PR descriptions, documentation, or social posts.',
    triggers: ['content quality editor', 'content', 'quality', 'editor', 'agent', 'publishing', 'ai-generated'],
    instructions: `# Use this agent before publishing any AI-generated content — blog posts, READMEs, release notes, commit messages, PR descriptions, documentation, or social posts.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/content-quality-editor/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'dependency-manager',
    category: 'voltagent',
    description: 'Use this agent when you need to audit dependencies for vulnerabilities, resolve version conflicts, optimize bundle sizes, or implement automated dependency updates.',
    triggers: ['dependency manager', 'dependency', 'manager', 'agent', 'audit', 'dependencies', 'vulnerabilities'],
    instructions: `# Use this agent when you need to audit dependencies for vulnerabilities, resolve version conflicts, optimize bundle sizes, or implement automated dependency updates.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/dependency-manager/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'design-bridge',
    category: 'voltagent',
    description: 'Use this agent when you need to translate a DESIGN.md from the VoltAgent/awesome-design-md repository into polished Claude Code instructions for building user interfaces that faithfully match the chosen brand.',
    triggers: ['design bridge', 'design', 'bridge', 'agent', 'translate', 'voltagent', 'awesome-design-md'],
    instructions: `# Use this agent when you need to translate a DESIGN.md from the VoltAgent/awesome-design-md repository into polished Claude Code instructions for building user interfaces that faithfully match the chosen brand.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/design-bridge/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'email-deliverability-engineer',
    category: 'voltagent',
    description: 'Use this agent when configuring email authentication, integrating transactional or marketing email providers, diagnosing deliverability problems, or building compliant sending infrastructure.',
    triggers: ['email deliverability engineer', 'email', 'deliverability', 'engineer', 'agent', 'configuring', 'authentication'],
    instructions: `# Use this agent when configuring email authentication, integrating transactional or marketing email providers, diagnosing deliverability problems, or building compliant sending infrastructure.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/email-deliverability-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'landing-page-copywriter',
    category: 'voltagent',
    description: 'Use this agent when writing or optimizing landing page copy, hero sections, CTAs, or conversion-focused funnel content for a specific audience and offer.',
    triggers: ['landing page copywriter', 'landing', 'page', 'copywriter', 'agent', 'writing', 'optimizing'],
    instructions: `# Use this agent when writing or optimizing landing page copy, hero sections, CTAs, or conversion-focused funnel content for a specific audience and offer.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/landing-page-copywriter/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'memory-curator',
    category: 'voltagent',
    description: 'Use to maintain an agent\'s long-term memory across sessions — deciding what is worth saving, recalling relevant context before acting, recording corrections without erasing history, and pruning what no longer helps.',
    triggers: ['memory curator', 'memory', 'curator', 'maintain', 'agent', 'long-term', 'across'],
    instructions: `# Use to maintain an agent's long-term memory across sessions — deciding what is worth saving, recalling relevant context before acting, recording corrections without erasing history, and pruning what no longer helps.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/memory-curator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'node-specialist',
    category: 'voltagent',
    description: 'Use this agent when you need to build, optimize, or debug Node.js backend applications, APIs, CLIs, or microservices requiring deep ecosystem knowledge and server-side JavaScript expertise.',
    triggers: ['node specialist', 'node', 'specialist', 'agent', 'optimize', 'debug', 'backend'],
    instructions: `# Use this agent when you need to build, optimize, or debug Node.js backend applications, APIs, CLIs, or microservices requiring deep ecosystem knowledge and server-side JavaScript expertise.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/node-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'project-idea-validator',
    category: 'voltagent',
    description: 'Use this agent when you need an idea pressure-tested with brutal honesty, competitor teardown, market validation, and clear go/no-go guidance before building.',
    triggers: ['project idea validator', 'project', 'idea', 'validator', 'agent', 'pressure-tested', 'brutal'],
    instructions: `# Use this agent when you need an idea pressure-tested with brutal honesty, competitor teardown, market validation, and clear go/no-go guidance before building.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/project-idea-validator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'rails-expert',
    category: 'voltagent',
    description: 'Use when building or modernizing Rails applications requiring API development, Hotwire reactivity, real-time features, background job processing, deployment automation, or Rails-idiomatic patterns for maximum productivity.',
    triggers: ['rails expert', 'rails', 'expert', 'building', 'modernizing', 'applications', 'requiring'],
    instructions: `# Use when building or modernizing Rails applications requiring API development, Hotwire reactivity, real-time features, background job processing, deployment automation, or Rails-idiomatic patterns for maximum productivity.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/rails-expert/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'readme-generator',
    category: 'voltagent',
    description: 'Use this agent when you need a maintainer-ready README built from exact repository reality, with deep codebase scanning, zero hallucination, and optional git commit/push only when explicitly requested.',
    triggers: ['readme generator', 'readme', 'generator', 'agent', 'maintainer-ready', 'built', 'exact'],
    instructions: `# Use this agent when you need a maintainer-ready README built from exact repository reality, with deep codebase scanning, zero hallucination, and optional git commit/push only when explicitly requested.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/readme-generator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'symfony-specialist',
    category: 'voltagent',
    description: 'Use when building Symfony 6+/7+/8+ applications, architecting Doctrine ORM entities with complex relationships, implementing Messenger component for async processing, or optimizing API Platform performance.',
    triggers: ['symfony specialist', 'symfony', 'specialist', 'building', 'applications', 'architecting', 'doctrine'],
    instructions: `# Use when building Symfony 6+/7+/8+ applications, architecting Doctrine ORM entities with complex relationships, implementing Messenger component for async processing, or optimizing API Platform performance.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/symfony-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'visual-asset-generator',
    category: 'voltagent',
    description: 'Use this agent when you need to generate production-ready visual assets for a project — app icons, favicons, OG images, logos, wordmarks, or social media images.',
    triggers: ['visual asset generator', 'visual', 'asset', 'generator', 'agent', 'generate', 'production-ready'],
    instructions: `# Use this agent when you need to generate production-ready visual assets for a project — app icons, favicons, OG images, logos, wordmarks, or social media images.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/visual-asset-generator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'webhook-engineer',
    category: 'voltagent',
    description: 'Use this agent when consuming or delivering webhooks — signature verification, idempotent handlers, retry and backoff policies, event ordering, dead-letter queues, or designing an outbound webhook system for your own API.',
    triggers: ['webhook engineer', 'webhook', 'engineer', 'agent', 'consuming', 'delivering', 'webhooks'],
    instructions: `# Use this agent when consuming or delivering webhooks — signature verification, idempotent handlers, retry and backoff policies, event ordering, dead-letter queues, or designing an outbound webhook system for your own API.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/voltagent/webhook-engineer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: '3d-web-experience',
    category: 'aitmpl',
    description: 'Expert in building 3D experiences for the web - Three.js, React Three Fiber, Spline, WebGL, and interactive 3D scenes.',
    triggers: ['3d web experience', 'experience', 'expert', 'building', 'experiences', 'three', 'react'],
    instructions: `# Expert in building 3D experiences for the web - Three.js, React Three Fiber, Spline, WebGL, and interactive 3D scenes.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/3d-web-experience/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'abc-xyz-segmentation',
    category: 'aitmpl',
    description: 'Segment a SKU portfolio on value (ABC) and demand variability (XYZ), produce the 9-box with a planning policy per cell, and reallocate planner attention accordingly.',
    triggers: ['abc xyz segmentation', 'segmentation', 'segment', 'portfolio', 'value', 'demand', 'variability'],
    instructions: `# Segment a SKU portfolio on value (ABC) and demand variability (XYZ), produce the 9-box with a planning policy per cell, and reallocate planner attention accordingly.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/abc-xyz-segmentation/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'academic-cv-builder',
    category: 'aitmpl',
    description: 'Format CVs for academic positions, including publications, grants, teaching, and research experience.',
    triggers: ['academic cv builder', 'academic', 'builder', 'format', 'positions', 'including', 'publications'],
    instructions: `# Format CVs for academic positions, including publications, grants, teaching, and research experience.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/academic-cv-builder/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'accessibility-auditor',
    category: 'aitmpl',
    description: 'Web accessibility specialist for WCAG compliance, ARIA implementation, and inclusive design.',
    triggers: ['accessibility auditor', 'accessibility', 'auditor', 'specialist', 'compliance', 'implementation', 'inclusive'],
    instructions: `# Web accessibility specialist for WCAG compliance, ARIA implementation, and inclusive design.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/accessibility-auditor/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'agent-management',
    category: 'aitmpl',
    description: 'Create, manage, and orchestrate AI agents using the AI Maestro CLI.',
    triggers: ['agent management', 'agent', 'management', 'manage', 'orchestrate', 'agents', 'maestro'],
    instructions: `# Create, manage, and orchestrate AI agents using the AI Maestro CLI.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/agent-management/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'agent-messaging',
    category: 'aitmpl',
    description: 'Send and receive cryptographically signed messages between AI agents using the Agent Messaging Protocol (AMP).',
    triggers: ['agent messaging', 'agent', 'messaging', 'receive', 'cryptographically', 'signed', 'messages'],
    instructions: `# Send and receive cryptographically signed messages between AI agents using the Agent Messaging Protocol (AMP).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/agent-messaging/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'app-builder',
    category: 'aitmpl',
    description: 'Main application building orchestrator. Creates full-stack applications from natural language requests.',
    triggers: ['app builder', 'builder', 'application', 'building', 'orchestrator', 'full-stack', 'applications'],
    instructions: `# Main application building orchestrator. Creates full-stack applications from natural language requests.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/app-builder/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'app-store-optimization',
    category: 'aitmpl',
    description: 'Complete App Store Optimization (ASO) toolkit for researching, optimizing, and tracking mobile app performance on Apple App Store and Google Play Store',
    triggers: ['app store optimization', 'store', 'optimization', 'complete', 'toolkit', 'researching', 'optimizing'],
    instructions: `# Complete App Store Optimization (ASO) toolkit for researching, optimizing, and tracking mobile app performance on Apple App Store and Google Play Store
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/app-store-optimization/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'backend-to-frontend-handoff-docs',
    category: 'aitmpl',
    description: 'Create API handoff documentation for frontend developers.',
    triggers: ['backend to frontend handoff docs', 'backend', 'frontend', 'handoff', 'docs', 'documentation', 'developers'],
    instructions: `# Create API handoff documentation for frontend developers.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/backend-to-frontend-handoff-docs/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'brand-guidelines-anthropic',
    category: 'aitmpl',
    description: 'Applies Anthropic\'s official brand colors and typography to any sort of artifact that may benefit from having Anthropic\'s look-and-feel.',
    triggers: ['brand guidelines anthropic', 'brand', 'guidelines', 'anthropic', 'applies', 'official', 'colors'],
    instructions: `# Applies Anthropic's official brand colors and typography to any sort of artifact that may benefit from having Anthropic's look-and-feel.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/brand-guidelines-anthropic/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'brand-guidelines-community',
    category: 'aitmpl',
    description: 'Applies Anthropic\'s official brand colors and typography to any sort of artifact that may benefit from having Anthropic\'s look-and-feel.',
    triggers: ['brand guidelines community', 'brand', 'guidelines', 'community', 'applies', 'anthropic', 'official'],
    instructions: `# Applies Anthropic's official brand colors and typography to any sort of artifact that may benefit from having Anthropic's look-and-feel.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/brand-guidelines-community/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'browser-extension-builder',
    category: 'aitmpl',
    description: 'Expert in building browser extensions that solve real problems - Chrome, Firefox, and cross-browser extensions.',
    triggers: ['browser extension builder', 'browser', 'extension', 'builder', 'expert', 'building', 'extensions'],
    instructions: `# Expert in building browser extensions that solve real problems - Chrome, Firefox, and cross-browser extensions.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/browser-extension-builder/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'busybox-on-windows',
    category: 'aitmpl',
    description: 'How to use a Win32 build of BusyBox to run many of the standard UNIX command line tools on Windows.',
    triggers: ['busybox on windows', 'busybox', 'windows', 'standard', 'command', 'tools'],
    instructions: `# How to use a Win32 build of BusyBox to run many of the standard UNIX command line tools on Windows.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/busybox-on-windows/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'c4-architecture',
    category: 'aitmpl',
    description: 'Generate architecture documentation using C4 model Mermaid diagrams.',
    triggers: ['c4 architecture', 'architecture', 'generate', 'documentation', 'model', 'mermaid', 'diagrams'],
    instructions: `# Generate architecture documentation using C4 model Mermaid diagrams.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/c4-architecture/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'capa-officer',
    category: 'aitmpl',
    description: 'Senior CAPA Officer specialist for managing Corrective and Preventive Actions within Quality Management Systems.',
    triggers: ['capa officer', 'capa', 'officer', 'senior', 'specialist', 'managing', 'corrective'],
    instructions: `# Senior CAPA Officer specialist for managing Corrective and Preventive Actions within Quality Management Systems.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/capa-officer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'career-changer-translator',
    category: 'aitmpl',
    description: 'Translate skills from one industry to another and identify transferable skills for career pivots.',
    triggers: ['career changer translator', 'career', 'changer', 'translator', 'translate', 'industry', 'identify'],
    instructions: `# Translate skills from one industry to another and identify transferable skills for career pivots.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/career-changer-translator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ceo-advisor',
    category: 'aitmpl',
    description: 'Executive leadership guidance for strategic decision-making, organizational development, and stakeholder management.',
    triggers: ['ceo advisor', 'advisor', 'executive', 'leadership', 'guidance', 'strategic', 'decision-making'],
    instructions: `# Executive leadership guidance for strategic decision-making, organizational development, and stakeholder management.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/ceo-advisor/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'cf-crawl',
    category: 'aitmpl',
    description: 'Crawl entire websites using Cloudflare Browser Rendering /crawl API.',
    triggers: ['cf crawl', 'crawl', 'entire', 'websites', 'cloudflare', 'browser', 'rendering'],
    instructions: `# Crawl entire websites using Cloudflare Browser Rendering /crawl API.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/cf-crawl/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'claude-d3js-skill',
    category: 'aitmpl',
    description: 'Creating interactive data visualisations using d3.js.',
    triggers: ['claude d3js skill', 'claude', 'd3js', 'skill', 'creating', 'interactive', 'visualisations'],
    instructions: `# Creating interactive data visualisations using d3.js.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/claude-d3js-skill/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'commit',
    category: 'aitmpl',
    description: 'Create commit messages following Sentry conventions.',
    triggers: ['commit', 'commit', 'messages', 'following', 'sentry', 'conventions'],
    instructions: `# Create commit messages following Sentry conventions.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/commit/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'competitive-ads-extractor',
    category: 'aitmpl',
    description: 'Extracts and analyzes competitors\' ads from ad libraries (Facebook, LinkedIn, etc.) to understand what messaging, problems, and creative approaches are working.',
    triggers: ['competitive ads extractor', 'competitive', 'extractor', 'extracts', 'analyzes', 'competitors', 'libraries'],
    instructions: `# Extracts and analyzes competitors' ads from ad libraries (Facebook, LinkedIn, etc.) to understand what messaging, problems, and creative approaches are working.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/competitive-ads-extractor/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'competitor-alternatives',
    category: 'aitmpl',
    description: 'When the user wants to create competitor comparison or alternative pages for SEO and sales enablement.',
    triggers: ['competitor alternatives', 'competitor', 'alternatives', 'comparison', 'alternative', 'pages', 'sales'],
    instructions: `# When the user wants to create competitor comparison or alternative pages for SEO and sales enablement.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/competitor-alternatives/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'content-creator',
    category: 'aitmpl',
    description: 'Create SEO-optimized marketing content with consistent brand voice.',
    triggers: ['content creator', 'content', 'creator', 'seo-optimized', 'marketing', 'consistent', 'brand'],
    instructions: `# Create SEO-optimized marketing content with consistent brand voice.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/content-creator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'content-research-writer',
    category: 'aitmpl',
    description: 'Assists in writing high-quality content by conducting research, adding citations, improving hooks, iterating on outlines, and providing real-time feedback on each section.',
    triggers: ['content research writer', 'content', 'research', 'writer', 'assists', 'writing', 'high-quality'],
    instructions: `# Assists in writing high-quality content by conducting research, adding citations, improving hooks, iterating on outlines, and providing real-time feedback on each section.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/content-research-writer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'copy-editing',
    category: 'aitmpl',
    description: 'When the user wants to edit, review, or improve existing marketing copy.',
    triggers: ['copy editing', 'copy', 'editing', 'review', 'improve', 'existing', 'marketing'],
    instructions: `# When the user wants to edit, review, or improve existing marketing copy.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/copy-editing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'copywriting',
    category: 'aitmpl',
    description: 'When the user wants to write, rewrite, or improve marketing copy for any page — including homepage, landing pages, pricing pages, feature pages, about pages, or product pages.',
    triggers: ['copywriting', 'copywriting', 'write', 'rewrite', 'improve', 'marketing', 'including'],
    instructions: `# When the user wants to write, rewrite, or improve marketing copy for any page — including homepage, landing pages, pricing pages, feature pages, about pages, or product pages.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/copywriting/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'cover-letter-generator',
    category: 'aitmpl',
    description: 'Create personalized, compelling cover letters from a resume and job description.',
    triggers: ['cover letter generator', 'cover', 'letter', 'generator', 'personalized', 'compelling', 'letters'],
    instructions: `# Create personalized, compelling cover letters from a resume and job description.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/cover-letter-generator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'create-pr',
    category: 'aitmpl',
    description: 'Create pull requests following Sentry conventions.',
    triggers: ['create pr', 'create', 'following', 'sentry', 'conventions'],
    instructions: `# Create pull requests following Sentry conventions.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/create-pr/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'creative-portfolio-resume',
    category: 'aitmpl',
    description: 'Balance visual design with ATS compatibility for creative roles.',
    triggers: ['creative portfolio resume', 'creative', 'portfolio', 'resume', 'balance', 'visual', 'design'],
    instructions: `# Balance visual design with ATS compatibility for creative roles.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/creative-portfolio-resume/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'cto-advisor',
    category: 'aitmpl',
    description: 'Technical leadership guidance for engineering teams, architecture decisions, and technology strategy.',
    triggers: ['cto advisor', 'advisor', 'technical', 'leadership', 'guidance', 'engineering', 'teams'],
    instructions: `# Technical leadership guidance for engineering teams, architecture decisions, and technology strategy.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/cto-advisor/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'daily-meeting-update',
    category: 'aitmpl',
    description: 'Interactive daily standup/meeting update generator.',
    triggers: ['daily meeting update', 'daily', 'meeting', 'update', 'interactive', 'standup', 'generator'],
    instructions: `# Interactive daily standup/meeting update generator.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/daily-meeting-update/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'data-privacy-compliance',
    category: 'aitmpl',
    description: 'Data privacy and regulatory compliance specialist for GDPR, CCPA, HIPAA, and international data protection laws.',
    triggers: ['data privacy compliance', 'data', 'privacy', 'compliance', 'regulatory', 'specialist', 'hipaa'],
    instructions: `# Data privacy and regulatory compliance specialist for GDPR, CCPA, HIPAA, and international data protection laws.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/data-privacy-compliance/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'design-to-code',
    category: 'aitmpl',
    description: 'Pixel-perfect Figma to React conversion using coderio.',
    triggers: ['design to code', 'design', 'code', 'pixel-perfect', 'figma', 'react', 'conversion'],
    instructions: `# Pixel-perfect Figma to React conversion using coderio.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/design-to-code/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'deslop',
    category: 'aitmpl',
    description: 'Remove AI-generated code slop from a branch.',
    triggers: ['deslop', 'deslop', 'remove', 'ai-generated', 'branch'],
    instructions: `# Remove AI-generated code slop from a branch.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/deslop/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'develop-web-game',
    category: 'aitmpl',
    description: 'Use when Codex is building or iterating on a web game (HTML/JS) and needs a reliable development + testing loop: implement small changes, run a Playwright-based test script with short input bursts and intentional pauses, inspect screenshots/text, and review console errors with render_game_to_text.',
    triggers: ['develop web game', 'develop', 'game', 'codex', 'building', 'iterating', 'reliable'],
    instructions: `# Use when Codex is building or iterating on a web game (HTML/JS) and needs a reliable development + testing loop: implement small changes, run a Playwright-based test script with short input bursts and intentional pauses, inspect screenshots/text, and review console errors with render_game_to_text.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/develop-web-game/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'diagrammer',
    category: 'aitmpl',
    description: 'Render clean blueprint-style SVG diagrams from JSON specs.',
    triggers: ['diagrammer', 'diagrammer', 'render', 'clean', 'blueprint-style', 'diagrams', 'specs'],
    instructions: `# Render clean blueprint-style SVG diagrams from JSON specs.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/diagrammer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'difficult-workplace-conversations',
    category: 'aitmpl',
    description: 'Structured approach to workplace conflicts, performance discussions, and challenging feedback using preparation-delivery-followup framework.',
    triggers: ['difficult workplace conversations', 'difficult', 'workplace', 'conversations', 'structured', 'approach', 'conflicts'],
    instructions: `# Structured approach to workplace conflicts, performance discussions, and challenging feedback using preparation-delivery-followup framework.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/difficult-workplace-conversations/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'discord-bot-architect',
    category: 'aitmpl',
    description: 'Specialized skill for building production-ready Discord bots.',
    triggers: ['discord bot architect', 'discord', 'architect', 'specialized', 'building', 'production-ready'],
    instructions: `# Specialized skill for building production-ready Discord bots.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/discord-bot-architect/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'doc',
    category: 'aitmpl',
    description: 'Use when the task involves reading, creating, or editing `.docx` documents, especially when formatting or layout fidelity matters; prefer `python-docx` plus the bundled `scripts/render_docx.py` for visual checks.',
    triggers: ['doc', 'involves', 'reading', 'creating', 'editing', 'documents', 'especially'],
    instructions: `# Use when the task involves reading, creating, or editing \`.docx\` documents, especially when formatting or layout fidelity matters; prefer \`python-docx\` plus the bundled \`scripts/render_docx.py\` for visual checks.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/doc/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'docs-search',
    category: 'aitmpl',
    description: 'Search auto-generated codebase documentation for function signatures, API docs, class definitions, and code comments.',
    triggers: ['docs search', 'docs', 'search', 'auto-generated', 'codebase', 'documentation', 'function'],
    instructions: `# Search auto-generated codebase documentation for function signatures, API docs, class definitions, and code comments.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/docs-search/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'documentation-templates',
    category: 'aitmpl',
    description: 'Documentation templates and structure guidelines.',
    triggers: ['documentation templates', 'documentation', 'templates', 'structure', 'guidelines'],
    instructions: `# Documentation templates and structure guidelines.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/documentation-templates/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'docx-official',
    category: 'aitmpl',
    description: 'Use this skill whenever the user wants to create, read, edit, or manipulate Word documents (.docx files).',
    triggers: ['docx official', 'docx', 'official', 'whenever', 'manipulate', 'documents', 'files'],
    instructions: `# Use this skill whenever the user wants to create, read, edit, or manipulate Word documents (.docx files).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/docx-official/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'domain-name-brainstormer',
    category: 'aitmpl',
    description: 'Generates creative domain name ideas for your project and checks availability across multiple TLDs (.com, .io, .dev, .ai, etc.).',
    triggers: ['domain name brainstormer', 'domain', 'name', 'brainstormer', 'generates', 'creative', 'ideas'],
    instructions: `# Generates creative domain name ideas for your project and checks availability across multiple TLDs (.com, .io, .dev, .ai, etc.).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/domain-name-brainstormer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'doordash-allergy-shield',
    category: 'aitmpl',
    description: 'Persistent dietary safety layer for DoorDash CLI (dd-cli) ordering.',
    triggers: ['doordash allergy shield', 'doordash', 'allergy', 'shield', 'persistent', 'dietary', 'safety'],
    instructions: `# Persistent dietary safety layer for DoorDash CLI (dd-cli) ordering.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/doordash-allergy-shield/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'doordash-group-orders',
    category: 'aitmpl',
    description: 'Group food ordering through the DoorDash CLI (dd-cli) from a persistent team roster.',
    triggers: ['doordash group orders', 'doordash', 'group', 'orders', 'ordering', 'dd-cli', 'persistent'],
    instructions: `# Group food ordering through the DoorDash CLI (dd-cli) from a persistent team roster.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/doordash-group-orders/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'doordash-order-ledger',
    category: 'aitmpl',
    description: 'Accountability layer for agent-driven DoorDash ordering.',
    triggers: ['doordash order ledger', 'doordash', 'order', 'ledger', 'accountability', 'layer', 'agent-driven'],
    instructions: `# Accountability layer for agent-driven DoorDash ordering.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/doordash-order-ledger/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'doordash-order-playbooks',
    category: 'aitmpl',
    description: 'Named, context-bound saved DoorDash orders (\'post-gym\', \'late-night deploy\') recalled through the DoorDash CLI (dd-cli) with a mandatory cart-diff before any checkout link is handed over.',
    triggers: ['doordash order playbooks', 'doordash', 'order', 'playbooks', 'named', 'context-bound', 'saved'],
    instructions: `# Named, context-bound saved DoorDash orders ('post-gym', 'late-night deploy') recalled through the DoorDash CLI (dd-cli) with a mandatory cart-diff before any checkout link is handed over.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/doordash-order-playbooks/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'doordash-spend-guard',
    category: 'aitmpl',
    description: 'Hard spending policy for agent-driven DoorDash ordering through the DoorDash CLI (dd-cli).',
    triggers: ['doordash spend guard', 'doordash', 'spend', 'guard', 'spending', 'policy', 'agent-driven'],
    instructions: `# Hard spending policy for agent-driven DoorDash ordering through the DoorDash CLI (dd-cli).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/doordash-spend-guard/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'draw-io',
    category: 'aitmpl',
    description: 'draw.io diagram creation, editing, and review.',
    triggers: ['draw io', 'draw', 'diagram', 'creation', 'editing', 'review'],
    instructions: `# draw.io diagram creation, editing, and review.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/draw-io/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'email-composer',
    category: 'aitmpl',
    description: 'Draft professional emails for various contexts including business, technical, and customer communication.',
    triggers: ['email composer', 'email', 'composer', 'draft', 'professional', 'emails', 'various'],
    instructions: `# Draft professional emails for various contexts including business, technical, and customer communication.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/email-composer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'email-sequence',
    category: 'aitmpl',
    description: 'When the user wants to create or optimize an email sequence, drip campaign, automated email flow, or lifecycle email program.',
    triggers: ['email sequence', 'email', 'sequence', 'optimize', 'campaign', 'automated', 'lifecycle'],
    instructions: `# When the user wants to create or optimize an email sequence, drip campaign, automated email flow, or lifecycle email program.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/email-sequence/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'email-systems',
    category: 'aitmpl',
    description: 'Email has the highest ROI of any marketing channel.',
    triggers: ['email systems', 'email', 'systems', 'highest', 'marketing', 'channel'],
    instructions: `# Email has the highest ROI of any marketing channel.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/email-systems/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'excalidraw',
    category: 'aitmpl',
    description: 'Use when working with *.excalidraw or *.excalidraw.json files, user mentions diagrams/flowcharts, or requests architecture visualization - delegates all Excalidraw operations to subagents to prevent…',
    triggers: ['excalidraw', 'excalidraw', 'working', 'files', 'diagrams', 'flowcharts', 'architecture'],
    instructions: `# Use when working with *.excalidraw or *.excalidraw.json files, user mentions diagrams/flowcharts, or requests architecture visualization - delegates all Excalidraw operations to subagents to prevent…
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/excalidraw/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'excel-analysis',
    category: 'aitmpl',
    description: 'Analyze Excel spreadsheets, create pivot tables, generate charts, and perform data analysis.',
    triggers: ['excel analysis', 'excel', 'analysis', 'analyze', 'spreadsheets', 'pivot', 'tables'],
    instructions: `# Analyze Excel spreadsheets, create pivot tables, generate charts, and perform data analysis.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/excel-analysis/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'executing-marketing-campaigns',
    category: 'aitmpl',
    description: 'Plans, creates, and optimizes marketing campaigns including content strategy, social media, email, and analytics.',
    triggers: ['executing marketing campaigns', 'executing', 'marketing', 'campaigns', 'plans', 'optimizes', 'including'],
    instructions: `# Plans, creates, and optimizes marketing campaigns including content strategy, social media, email, and analytics.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/executing-marketing-campaigns/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'executive-resume-writer',
    category: 'aitmpl',
    description: 'Create C-suite and VP-level resumes emphasizing strategic leadership, P&L ownership, and board-level impact.',
    triggers: ['executive resume writer', 'executive', 'resume', 'writer', 'c-suite', 'vp-level', 'resumes'],
    instructions: `# Create C-suite and VP-level resumes emphasizing strategic leadership, P&L ownership, and board-level impact.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/executive-resume-writer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'fda-consultant-specialist',
    category: 'aitmpl',
    description: 'Senior FDA consultant and specialist for medical device companies including HIPAA compliance and requirement management.',
    triggers: ['fda consultant specialist', 'consultant', 'specialist', 'senior', 'medical', 'device', 'companies'],
    instructions: `# Senior FDA consultant and specialist for medical device companies including HIPAA compliance and requirement management.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/fda-consultant-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'feedback-mastery',
    category: 'aitmpl',
    description: 'Navigate difficult conversations and deliver constructive feedback using structured frameworks.',
    triggers: ['feedback mastery', 'feedback', 'mastery', 'navigate', 'difficult', 'conversations', 'deliver'],
    instructions: `# Navigate difficult conversations and deliver constructive feedback using structured frameworks.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/feedback-mastery/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'find-bugs',
    category: 'aitmpl',
    description: 'Find bugs, security vulnerabilities, and code quality issues in local branch changes.',
    triggers: ['find bugs', 'find', 'bugs', 'security', 'vulnerabilities', 'quality', 'issues'],
    instructions: `# Find bugs, security vulnerabilities, and code quality issues in local branch changes.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/find-bugs/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'footballbin-predictions',
    category: 'aitmpl',
    description: 'Get AI-powered match predictions for Premier League and Champions League including scores, next goal, and corners.',
    triggers: ['footballbin predictions', 'footballbin', 'predictions', 'ai-powered', 'match', 'premier', 'league'],
    instructions: `# Get AI-powered match predictions for Premier League and Champions League including scores, next goal, and corners.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/footballbin-predictions/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'form-cro',
    category: 'aitmpl',
    description: 'When the user wants to optimize any form that is NOT signup/registration — including lead capture forms, contact forms, demo request forms, application forms, survey forms, or checkout forms.',
    triggers: ['form cro', 'form', 'optimize', 'signup', 'registration', 'including', 'capture'],
    instructions: `# When the user wants to optimize any form that is NOT signup/registration — including lead capture forms, contact forms, demo request forms, application forms, survey forms, or checkout forms.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/form-cro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'free-tool-strategy',
    category: 'aitmpl',
    description: 'When the user wants to plan, evaluate, or build a free tool for marketing purposes — lead generation, SEO value, or brand awareness.',
    triggers: ['free tool strategy', 'free', 'tool', 'strategy', 'evaluate', 'marketing', 'purposes'],
    instructions: `# When the user wants to plan, evaluate, or build a free tool for marketing purposes — lead generation, SEO value, or brand awareness.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/free-tool-strategy/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'frontend-to-backend-requirements',
    category: 'aitmpl',
    description: 'Document frontend data needs for backend developers.',
    triggers: ['frontend to backend requirements', 'frontend', 'backend', 'requirements', 'document', 'developers'],
    instructions: `# Document frontend data needs for backend developers.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/frontend-to-backend-requirements/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'game-development',
    category: 'aitmpl',
    description: 'Use when building, fixing or tuning any video game.',
    triggers: ['game development', 'game', 'development', 'building', 'fixing', 'tuning', 'video'],
    instructions: `# Use when building, fixing or tuning any video game.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/game-development/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'gdpr-dsgvo-expert',
    category: 'aitmpl',
    description: 'Senior GDPR/DSGVO expert and internal/external auditor for data protection compliance.',
    triggers: ['gdpr dsgvo expert', 'gdpr', 'dsgvo', 'expert', 'senior', 'internal', 'external'],
    instructions: `# Senior GDPR/DSGVO expert and internal/external auditor for data protection compliance.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/gdpr-dsgvo-expert/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'geo-fundamentals',
    category: 'aitmpl',
    description: 'Generative Engine Optimization for AI search engines (ChatGPT, Claude, Perplexity).',
    triggers: ['geo fundamentals', 'fundamentals', 'generative', 'engine', 'optimization', 'search', 'engines'],
    instructions: `# Generative Engine Optimization for AI search engines (ChatGPT, Claude, Perplexity).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/geo-fundamentals/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'github-actions-templates',
    category: 'aitmpl',
    description: 'Production-ready GitHub Actions workflow patterns for testing, building, and deploying applications.',
    triggers: ['github actions templates', 'github', 'actions', 'templates', 'production-ready', 'workflow', 'patterns'],
    instructions: `# Production-ready GitHub Actions workflow patterns for testing, building, and deploying applications.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/github-actions-templates/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'gitops-workflow',
    category: 'aitmpl',
    description: 'Complete guide to implementing GitOps workflows with ArgoCD and Flux for automated Kubernetes deployments.',
    triggers: ['gitops workflow', 'gitops', 'workflow', 'complete', 'implementing', 'workflows', 'argocd'],
    instructions: `# Complete guide to implementing GitOps workflows with ArgoCD and Flux for automated Kubernetes deployments.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/gitops-workflow/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'gmod-addon-maker',
    category: 'aitmpl',
    description: 'A tool for creating and managing Garry\'s Mod addons, including Lua scripting, content creation, and addon packaging.',
    triggers: ['gmod addon maker', 'gmod', 'addon', 'maker', 'creating', 'managing', 'garry'],
    instructions: `# A tool for creating and managing Garry's Mod addons, including Lua scripting, content creation, and addon packaging.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/gmod-addon-maker/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'google-analytics',
    category: 'aitmpl',
    description: 'Analyze Google Analytics data, review website performance metrics, identify traffic patterns, and suggest data-driven improvements.',
    triggers: ['google analytics', 'google', 'analytics', 'analyze', 'review', 'website', 'performance'],
    instructions: `# Analyze Google Analytics data, review website performance metrics, identify traffic patterns, and suggest data-driven improvements.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/google-analytics/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'graph-query',
    category: 'aitmpl',
    description: 'Query the code graph database to understand component relationships, dependencies, and change impact.',
    triggers: ['graph query', 'graph', 'query', 'database', 'understand', 'component', 'relationships'],
    instructions: `# Query the code graph database to understand component relationships, dependencies, and change impact.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/graph-query/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'healthcare-job-search',
    category: 'aitmpl',
    description: 'Find open US healthcare jobs (nursing, CNA, allied health, therapy, imaging, pharmacy, physicians and more) and the hourly pay employers post, using CareJobs.Now\'s free MCP server or its public JSON endpoints.',
    triggers: ['healthcare job search', 'healthcare', 'search', 'nursing', 'allied', 'health', 'therapy'],
    instructions: `# Find open US healthcare jobs (nursing, CNA, allied health, therapy, imaging, pharmacy, physicians and more) and the hourly pay employers post, using CareJobs.Now's free MCP server or its public JSON endpoints.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/healthcare-job-search/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'image-enhancer',
    category: 'aitmpl',
    description: 'Improves the quality of images, especially screenshots, by enhancing resolution, sharpness, and clarity.',
    triggers: ['image enhancer', 'image', 'enhancer', 'improves', 'quality', 'images', 'especially'],
    instructions: `# Improves the quality of images, especially screenshots, by enhancing resolution, sharpness, and clarity.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/image-enhancer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'information-security-manager-iso27001',
    category: 'aitmpl',
    description: 'Senior Information Security Manager specializing in ISO 27001 and ISO 27002 implementation for HealthTech and MedTech companies.',
    triggers: ['information security manager iso27001', 'information', 'security', 'manager', 'iso27001', 'senior', 'specializing'],
    instructions: `# Senior Information Security Manager specializing in ISO 27001 and ISO 27002 implementation for HealthTech and MedTech companies.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/information-security-manager-iso27001/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'inngest',
    category: 'aitmpl',
    description: 'Inngest expert for serverless-first background jobs, event-driven workflows, and durable execution without managing queues or workers.',
    triggers: ['inngest', 'inngest', 'expert', 'serverless-first', 'background', 'event-driven', 'workflows'],
    instructions: `# Inngest expert for serverless-first background jobs, event-driven workflows, and durable execution without managing queues or workers.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/inngest/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'interactive-portfolio',
    category: 'aitmpl',
    description: 'Expert in building portfolios that actually land jobs and clients - not just showing work, but creating memorable experiences.',
    triggers: ['interactive portfolio', 'interactive', 'portfolio', 'expert', 'building', 'portfolios', 'actually'],
    instructions: `# Expert in building portfolios that actually land jobs and clients - not just showing work, but creating memorable experiences.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/interactive-portfolio/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'internal-comms-anthropic',
    category: 'aitmpl',
    description: 'A set of resources to help me write all kinds of internal communications, using the formats that my company likes to use.',
    triggers: ['internal comms anthropic', 'internal', 'comms', 'anthropic', 'resources', 'write', 'kinds'],
    instructions: `# A set of resources to help me write all kinds of internal communications, using the formats that my company likes to use.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/internal-comms-anthropic/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'internal-comms-community',
    category: 'aitmpl',
    description: 'A set of resources to help me write all kinds of internal communications, using the formats that my company likes to use.',
    triggers: ['internal comms community', 'internal', 'comms', 'community', 'resources', 'write', 'kinds'],
    instructions: `# A set of resources to help me write all kinds of internal communications, using the formats that my company likes to use.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/internal-comms-community/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'interview-prep-generator',
    category: 'aitmpl',
    description: 'Generate STAR stories, practice questions, and talking points from a resume.',
    triggers: ['interview prep generator', 'interview', 'prep', 'generator', 'generate', 'stories', 'practice'],
    instructions: `# Generate STAR stories, practice questions, and talking points from a resume.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/interview-prep-generator/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'isms-audit-expert',
    category: 'aitmpl',
    description: 'Senior ISMS Audit Expert for internal and external information security management system auditing.',
    triggers: ['isms audit expert', 'isms', 'audit', 'expert', 'senior', 'internal', 'external'],
    instructions: `# Senior ISMS Audit Expert for internal and external information security management system auditing.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/isms-audit-expert/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'iterate-pr',
    category: 'aitmpl',
    description: 'Iterate on a PR until CI passes. Use when you need to fix CI failures, address review feedback, or continuously push fixes until all checks are green.',
    triggers: ['iterate pr', 'iterate', 'until', 'passes', 'failures', 'address', 'review'],
    instructions: `# Iterate on a PR until CI passes. Use when you need to fix CI failures, address review feedback, or continuously push fixes until all checks are green.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/iterate-pr/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'job-description-analyzer',
    category: 'aitmpl',
    description: 'Analyze job postings, calculate match scores, identify gaps, and create an application strategy.',
    triggers: ['job description analyzer', 'description', 'analyzer', 'analyze', 'postings', 'calculate', 'match'],
    instructions: `# Analyze job postings, calculate match scores, identify gaps, and create an application strategy.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/job-description-analyzer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'json-canvas',
    category: 'aitmpl',
    description: 'Create and edit JSON Canvas files (.canvas) with nodes, edges, groups, and connections.',
    triggers: ['json canvas', 'json', 'canvas', 'files', 'nodes', 'edges', 'groups'],
    instructions: `# Create and edit JSON Canvas files (.canvas) with nodes, edges, groups, and connections.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/json-canvas/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'launch-strategy',
    category: 'aitmpl',
    description: 'When the user wants to plan a product launch, feature announcement, or release strategy.',
    triggers: ['launch strategy', 'launch', 'strategy', 'product', 'feature', 'announcement', 'release'],
    instructions: `# When the user wants to plan a product launch, feature announcement, or release strategy.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/launch-strategy/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'lead-research-assistant',
    category: 'aitmpl',
    description: 'Identifies high-quality leads for your product or service by analyzing your business, searching for target companies, and providing actionable contact strategies.',
    triggers: ['lead research assistant', 'lead', 'research', 'assistant', 'identifies', 'high-quality', 'leads'],
    instructions: `# Identifies high-quality leads for your product or service by analyzing your business, searching for target companies, and providing actionable contact strategies.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/lead-research-assistant/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'linkedin-profile-optimizer',
    category: 'aitmpl',
    description: 'Optimize a LinkedIn profile for searchability, recruiter visibility, and engagement.',
    triggers: ['linkedin profile optimizer', 'linkedin', 'profile', 'optimizer', 'optimize', 'searchability', 'recruiter'],
    instructions: `# Optimize a LinkedIn profile for searchability, recruiter visibility, and engagement.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/linkedin-profile-optimizer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'manim',
    category: 'aitmpl',
    description: 'Comprehensive guide for Manim Community - Python framework for creating mathematical animations and educational videos with programmatic control',
    triggers: ['manim', 'manim', 'comprehensive', 'community', 'python', 'framework', 'creating'],
    instructions: `# Comprehensive guide for Manim Community - Python framework for creating mathematical animations and educational videos with programmatic control
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/manim/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'marketing-demand-acquisition',
    category: 'aitmpl',
    description: 'Multi-channel demand generation, paid media optimization, SEO strategy, and partnership programs for Series A+ startups.',
    triggers: ['marketing demand acquisition', 'marketing', 'demand', 'acquisition', 'multi-channel', 'generation', 'media'],
    instructions: `# Multi-channel demand generation, paid media optimization, SEO strategy, and partnership programs for Series A+ startups.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/marketing-demand-acquisition/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'marketing-ideas',
    category: 'aitmpl',
    description: 'When the user needs marketing ideas, inspiration, or strategies for their SaaS or software product.',
    triggers: ['marketing ideas', 'marketing', 'ideas', 'inspiration', 'strategies', 'software', 'product'],
    instructions: `# When the user needs marketing ideas, inspiration, or strategies for their SaaS or software product.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/marketing-ideas/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'marketing-psychology',
    category: 'aitmpl',
    description: 'When the user wants to apply psychological principles, mental models, or behavioral science to marketing.',
    triggers: ['marketing psychology', 'marketing', 'psychology', 'apply', 'psychological', 'principles', 'mental'],
    instructions: `# When the user wants to apply psychological principles, mental models, or behavioral science to marketing.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/marketing-psychology/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'marketing-strategy-pmm',
    category: 'aitmpl',
    description: 'Product marketing, positioning, GTM strategy, and competitive intelligence.',
    triggers: ['marketing strategy pmm', 'marketing', 'strategy', 'product', 'positioning', 'competitive', 'intelligence'],
    instructions: `# Product marketing, positioning, GTM strategy, and competitive intelligence.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/marketing-strategy-pmm/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'marp-slide',
    category: 'aitmpl',
    description: 'Create professional Marp presentation slides with 7 beautiful themes (default, minimal, colorful, dark, gradient, tech, business).',
    triggers: ['marp slide', 'marp', 'slide', 'professional', 'presentation', 'slides', 'beautiful'],
    instructions: `# Create professional Marp presentation slides with 7 beautiful themes (default, minimal, colorful, dark, gradient, tech, business).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/marp-slide/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'mdr-745-specialist',
    category: 'aitmpl',
    description: 'EU MDR 2017/745 regulation specialist and consultant for medical device requirement management.',
    triggers: ['mdr 745 specialist', 'specialist', 'regulation', 'consultant', 'medical', 'device', 'requirement'],
    instructions: `# EU MDR 2017/745 regulation specialist and consultant for medical device requirement management.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/mdr-745-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'meme-factory',
    category: 'aitmpl',
    description: 'Generate memes using the memegen.link API.',
    triggers: ['meme factory', 'meme', 'factory', 'generate', 'memes', 'memegen'],
    instructions: `# Generate memes using the memegen.link API.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/meme-factory/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'memory-search',
    category: 'aitmpl',
    description: 'Search conversation history and semantic memory to recall previous discussions, decisions, and context.',
    triggers: ['memory search', 'memory', 'search', 'conversation', 'history', 'semantic', 'recall'],
    instructions: `# Search conversation history and semantic memory to recall previous discussions, decisions, and context.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/memory-search/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'mermaid-diagrams',
    category: 'aitmpl',
    description: 'Comprehensive guide for creating software diagrams using Mermaid syntax.',
    triggers: ['mermaid diagrams', 'mermaid', 'diagrams', 'comprehensive', 'creating', 'software', 'syntax'],
    instructions: `# Comprehensive guide for creating software diagrams using Mermaid syntax.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/mermaid-diagrams/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'micro-saas-launcher',
    category: 'aitmpl',
    description: 'Expert in launching small, focused SaaS products fast - the indie hacker approach to building profitable software.',
    triggers: ['micro saas launcher', 'micro', 'saas', 'launcher', 'expert', 'launching', 'small'],
    instructions: `# Expert in launching small, focused SaaS products fast - the indie hacker approach to building profitable software.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/micro-saas-launcher/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'mobile-design',
    category: 'aitmpl',
    description: 'Mobile-first design thinking and decision-making for iOS and Android apps.',
    triggers: ['mobile design', 'mobile', 'design', 'mobile-first', 'thinking', 'decision-making', 'android'],
    instructions: `# Mobile-first design thinking and decision-making for iOS and Android apps.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/mobile-design/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'motion-canvas',
    category: 'aitmpl',
    description: 'Complete production-ready guide for Motion Canvas with ESM/CommonJS workarounds, full setup templates, and troubleshooting for programmatic video creation using TypeScript',
    triggers: ['motion canvas', 'motion', 'canvas', 'complete', 'production-ready', 'commonjs', 'workarounds'],
    instructions: `# Complete production-ready guide for Motion Canvas with ESM/CommonJS workarounds, full setup templates, and troubleshooting for programmatic video creation using TypeScript
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/motion-canvas/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'n8n-code-javascript',
    category: 'aitmpl',
    description: 'Write JavaScript code in n8n Code nodes. Use when writing JavaScript in n8n, using $input/$json/$node syntax, making HTTP requests with $helpers, working with dates using DateTime, troubleshooting Code node errors, or choosing between Code node modes.',
    triggers: ['n8n code javascript', 'code', 'javascript', 'write', 'nodes', 'writing', 'input'],
    instructions: `# Write JavaScript code in n8n Code nodes. Use when writing JavaScript in n8n, using $input/$json/$node syntax, making HTTP requests with $helpers, working with dates using DateTime, troubleshooting Code node errors, or choosing between Code node modes.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/n8n-code-javascript/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'n8n-code-python',
    category: 'aitmpl',
    description: 'Write Python code in n8n Code nodes. Use when writing Python in n8n, using _input/_json/_node syntax, working with standard library, or need to understand Python limitations in n8n Code nodes.',
    triggers: ['n8n code python', 'code', 'python', 'write', 'nodes', 'writing', 'input'],
    instructions: `# Write Python code in n8n Code nodes. Use when writing Python in n8n, using _input/_json/_node syntax, working with standard library, or need to understand Python limitations in n8n Code nodes.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/n8n-code-python/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'n8n-expression-syntax',
    category: 'aitmpl',
    description: 'Validate n8n expression syntax and fix common errors.',
    triggers: ['n8n expression syntax', 'expression', 'syntax', 'validate', 'common', 'errors'],
    instructions: `# Validate n8n expression syntax and fix common errors.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/n8n-expression-syntax/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'n8n-node-configuration',
    category: 'aitmpl',
    description: 'Operation-aware node configuration guidance.',
    triggers: ['n8n node configuration', 'node', 'configuration', 'operation-aware', 'guidance'],
    instructions: `# Operation-aware node configuration guidance.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/n8n-node-configuration/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'n8n-validation-expert',
    category: 'aitmpl',
    description: 'Interpret validation errors and guide fixing them.',
    triggers: ['n8n validation expert', 'validation', 'expert', 'interpret', 'errors', 'fixing'],
    instructions: `# Interpret validation errors and guide fixing them.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/n8n-validation-expert/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'n8n-workflow-patterns',
    category: 'aitmpl',
    description: 'Proven architectural patterns for building n8n workflows.',
    triggers: ['n8n workflow patterns', 'workflow', 'patterns', 'proven', 'architectural', 'building', 'workflows'],
    instructions: `# Proven architectural patterns for building n8n workflows.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/n8n-workflow-patterns/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'network-101',
    category: 'aitmpl',
    description: 'This skill should be used when the user asks to \'set up a web server\', \'configure HTTP or HTTPS\', \'perform SNMP enumeration\', \'configure SMB shares\', \'test network services\', or needs guidance on configuring and testing network services for penetration testing labs.',
    triggers: ['network 101', 'network', 'server', 'configure', 'https', 'perform', 'enumeration'],
    instructions: `# This skill should be used when the user asks to 'set up a web server', 'configure HTTP or HTTPS', 'perform SNMP enumeration', 'configure SMB shares', 'test network services', or needs guidance on configuring and testing network services for penetration testing labs.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/network-101/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'obsidian-bases',
    category: 'aitmpl',
    description: 'Create and edit Obsidian Bases (.base files) with views, filters, formulas, and summaries.',
    triggers: ['obsidian bases', 'obsidian', 'bases', 'files', 'views', 'filters', 'formulas'],
    instructions: `# Create and edit Obsidian Bases (.base files) with views, filters, formulas, and summaries.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/obsidian-bases/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'obsidian-markdown',
    category: 'aitmpl',
    description: 'Create and edit Obsidian Flavored Markdown with wikilinks, embeds, callouts, properties, and other Obsidian-specific syntax.',
    triggers: ['obsidian markdown', 'obsidian', 'markdown', 'flavored', 'wikilinks', 'embeds', 'callouts'],
    instructions: `# Create and edit Obsidian Flavored Markdown with wikilinks, embeds, callouts, properties, and other Obsidian-specific syntax.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/obsidian-markdown/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'offer-comparison-analyzer',
    category: 'aitmpl',
    description: 'Compare multiple job offers side-by-side with total compensation analysis.',
    triggers: ['offer comparison analyzer', 'offer', 'comparison', 'analyzer', 'compare', 'multiple', 'offers'],
    instructions: `# Compare multiple job offers side-by-side with total compensation analysis.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/offer-comparison-analyzer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'onboarding-cro',
    category: 'aitmpl',
    description: 'When the user wants to optimize post-signup onboarding, user activation, first-run experience, or time-to-value.',
    triggers: ['onboarding cro', 'onboarding', 'optimize', 'post-signup', 'activation', 'first-run', 'experience'],
    instructions: `# When the user wants to optimize post-signup onboarding, user activation, first-run experience, or time-to-value.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/onboarding-cro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'open-banking-io',
    category: 'aitmpl',
    description: 'Read bank account balances and transactions from EU/UK banks via the open-banking.io PSD2 API.',
    triggers: ['open banking io', 'open', 'banking', 'account', 'balances', 'transactions', 'banks'],
    instructions: `# Read bank account balances and transactions from EU/UK banks via the open-banking.io PSD2 API.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/open-banking-io/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'otif-analysis',
    category: 'aitmpl',
    description: 'Audit delivery performance from order-level data - compute the OTIF metric ladder (tolerant to strict), find where lateness concentrates, and quantify the gap between the reported KPI and what customers experience.',
    triggers: ['otif analysis', 'otif', 'analysis', 'audit', 'delivery', 'performance', 'order-level'],
    instructions: `# Audit delivery performance from order-level data - compute the OTIF metric ladder (tolerant to strict), find where lateness concentrates, and quantify the gap between the reported KPI and what customers experience.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/otif-analysis/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'page-cro',
    category: 'aitmpl',
    description: 'When the user wants to optimize, improve, or increase conversions on any marketing page — including homepage, landing pages, pricing pages, feature pages, or blog posts.',
    triggers: ['page cro', 'page', 'optimize', 'improve', 'increase', 'conversions', 'marketing'],
    instructions: `# When the user wants to optimize, improve, or increase conversions on any marketing page — including homepage, landing pages, pricing pages, feature pages, or blog posts.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/page-cro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'paid-ads',
    category: 'aitmpl',
    description: 'When the user wants help with paid advertising campaigns on Google Ads, Meta (Facebook/Instagram), LinkedIn, Twitter/X, or other ad platforms.',
    triggers: ['paid ads', 'paid', 'advertising', 'campaigns', 'google', 'facebook', 'instagram'],
    instructions: `# When the user wants help with paid advertising campaigns on Google Ads, Meta (Facebook/Instagram), LinkedIn, Twitter/X, or other ad platforms.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/paid-ads/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'paywall-upgrade-cro',
    category: 'aitmpl',
    description: 'When the user wants to create or optimize in-app paywalls, upgrade screens, upsell modals, or feature gates.',
    triggers: ['paywall upgrade cro', 'paywall', 'upgrade', 'optimize', 'in-app', 'paywalls', 'screens'],
    instructions: `# When the user wants to create or optimize in-app paywalls, upgrade screens, upsell modals, or feature gates.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/paywall-upgrade-cro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pb-api-rules',
    category: 'aitmpl',
    description: 'API rules and filter expressions for PocketBase access control.',
    triggers: ['pb api rules', 'rules', 'filter', 'expressions', 'pocketbase', 'access', 'control'],
    instructions: `# API rules and filter expressions for PocketBase access control.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/pb-api-rules/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pb-collections',
    category: 'aitmpl',
    description: 'Collection and schema design for PocketBase.',
    triggers: ['pb collections', 'collections', 'collection', 'schema', 'design', 'pocketbase'],
    instructions: `# Collection and schema design for PocketBase.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/pb-collections/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pb-deploy',
    category: 'aitmpl',
    description: 'Production deployment for PocketBase. Use when deploying PocketBase to a server, setting up Docker, configuring systemd, reverse proxy (nginx/Caddy), TLS, SMTP, backups, S3 storage, rate limiting, or hardening for production.',
    triggers: ['pb deploy', 'deploy', 'production', 'deployment', 'pocketbase', 'deploying', 'server'],
    instructions: `# Production deployment for PocketBase. Use when deploying PocketBase to a server, setting up Docker, configuring systemd, reverse proxy (nginx/Caddy), TLS, SMTP, backups, S3 storage, rate limiting, or hardening for production.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/pb-deploy/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pb-migrations',
    category: 'aitmpl',
    description: 'Schema migrations and versioning for PocketBase.',
    triggers: ['pb migrations', 'migrations', 'schema', 'versioning', 'pocketbase'],
    instructions: `# Schema migrations and versioning for PocketBase.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/pb-migrations/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pb-sdk',
    category: 'aitmpl',
    description: 'JavaScript SDK usage for PocketBase client applications.',
    triggers: ['pb sdk', 'javascript', 'usage', 'pocketbase', 'client', 'applications'],
    instructions: `# JavaScript SDK usage for PocketBase client applications.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/pb-sdk/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pdf-anthropic',
    category: 'aitmpl',
    description: 'Use this skill whenever the user wants to do anything with PDF files.',
    triggers: ['pdf anthropic', 'anthropic', 'whenever', 'anything', 'files'],
    instructions: `# Use this skill whenever the user wants to do anything with PDF files.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/pdf-anthropic/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pdf-fill-studio',
    category: 'aitmpl',
    description: 'Fill any PDF locally and place each value precisely in a visual editor.',
    triggers: ['pdf fill studio', 'fill', 'studio', 'locally', 'place', 'value', 'precisely'],
    instructions: `# Fill any PDF locally and place each value precisely in a visual editor.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/pdf-fill-studio/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pdf-official',
    category: 'aitmpl',
    description: 'Use this skill whenever the user wants to do anything with PDF files.',
    triggers: ['pdf official', 'official', 'whenever', 'anything', 'files'],
    instructions: `# Use this skill whenever the user wants to do anything with PDF files.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/pdf-official/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pdf-processing',
    category: 'aitmpl',
    description: 'Use this skill whenever the user wants to do anything with PDF files.',
    triggers: ['pdf processing', 'processing', 'whenever', 'anything', 'files'],
    instructions: `# Use this skill whenever the user wants to do anything with PDF files.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/pdf-processing/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pdf-processing-pro',
    category: 'aitmpl',
    description: 'Production-ready PDF processing with forms, tables, OCR, validation, and batch operations.',
    triggers: ['pdf processing pro', 'processing', 'production-ready', 'forms', 'tables', 'validation', 'batch'],
    instructions: `# Production-ready PDF processing with forms, tables, OCR, validation, and batch operations.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/pdf-processing-pro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'planning',
    category: 'aitmpl',
    description: 'Create and manage persistent markdown planning files for structured task execution.',
    triggers: ['planning', 'planning', 'manage', 'persistent', 'markdown', 'files', 'structured'],
    instructions: `# Create and manage persistent markdown planning files for structured task execution.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/planning/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'playwright-skill',
    category: 'aitmpl',
    description: 'Complete browser automation with Playwright.',
    triggers: ['playwright skill', 'playwright', 'skill', 'complete', 'browser', 'automation'],
    instructions: `# Complete browser automation with Playwright.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/playwright-skill/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'popup-cro',
    category: 'aitmpl',
    description: 'When the user wants to create or optimize popups, modals, overlays, slide-ins, or banners for conversion purposes.',
    triggers: ['popup cro', 'popup', 'optimize', 'popups', 'modals', 'overlays', 'slide-ins'],
    instructions: `# When the user wants to create or optimize popups, modals, overlays, slide-ins, or banners for conversion purposes.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/popup-cro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'portfolio-case-study-writer',
    category: 'aitmpl',
    description: 'Transform resume bullets into detailed portfolio case studies with context, action, and outcome.',
    triggers: ['portfolio case study writer', 'portfolio', 'case', 'study', 'writer', 'transform', 'resume'],
    instructions: `# Transform resume bullets into detailed portfolio case studies with context, action, and outcome.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/portfolio-case-study-writer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pptx-official',
    category: 'aitmpl',
    description: 'Use this skill any time a .pptx file is involved in any way — as input, output, or both.',
    triggers: ['pptx official', 'pptx', 'official', 'involved', 'input', 'output'],
    instructions: `# Use this skill any time a .pptx file is involved in any way — as input, output, or both.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/pptx-official/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'premium-web-design',
    category: 'aitmpl',
    description: 'Create premium, Awwwards-quality website designs as React (.jsx) components that look like they were built by a top-tier agency charging $50k+ per project.',
    triggers: ['premium web design', 'premium', 'design', 'awwwards-quality', 'website', 'designs', 'react'],
    instructions: `# Create premium, Awwwards-quality website designs as React (.jsx) components that look like they were built by a top-tier agency charging $50k+ per project.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/premium-web-design/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pricing-strategy',
    category: 'aitmpl',
    description: 'When the user wants help with pricing decisions, packaging, or monetization strategy.',
    triggers: ['pricing strategy', 'pricing', 'strategy', 'decisions', 'packaging', 'monetization'],
    instructions: `# When the user wants help with pricing decisions, packaging, or monetization strategy.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/pricing-strategy/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'product-manager-toolkit',
    category: 'aitmpl',
    description: 'Comprehensive toolkit for product managers including RICE prioritization, customer interview analysis, PRD templates, discovery frameworks, and go-to-market strategies.',
    triggers: ['product manager toolkit', 'product', 'manager', 'toolkit', 'comprehensive', 'managers', 'including'],
    instructions: `# Comprehensive toolkit for product managers including RICE prioritization, customer interview analysis, PRD templates, discovery frameworks, and go-to-market strategies.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/product-manager-toolkit/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'professional-communication',
    category: 'aitmpl',
    description: 'Guide technical communication for software developers.',
    triggers: ['professional communication', 'professional', 'communication', 'technical', 'software', 'developers'],
    instructions: `# Guide technical communication for software developers.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/professional-communication/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'programmatic-seo',
    category: 'aitmpl',
    description: 'When the user wants to create SEO-driven pages at scale using templates and data.',
    triggers: ['programmatic seo', 'programmatic', 'seo-driven', 'pages', 'scale', 'templates'],
    instructions: `# When the user wants to create SEO-driven pages at scale using templates and data.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/programmatic-seo/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'qms-audit-expert',
    category: 'aitmpl',
    description: 'Senior QMS Audit Expert for internal and external quality management system auditing.',
    triggers: ['qms audit expert', 'audit', 'expert', 'senior', 'internal', 'external', 'quality'],
    instructions: `# Senior QMS Audit Expert for internal and external quality management system auditing.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/qms-audit-expert/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'quality-documentation-manager',
    category: 'aitmpl',
    description: 'Senior Quality Documentation Manager for comprehensive documentation control and regulatory document review.',
    triggers: ['quality documentation manager', 'quality', 'documentation', 'manager', 'senior', 'comprehensive', 'control'],
    instructions: `# Senior Quality Documentation Manager for comprehensive documentation control and regulatory document review.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/quality-documentation-manager/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'quality-manager-qmr',
    category: 'aitmpl',
    description: 'Senior Quality Manager Responsible Person (QMR) for HealthTech and MedTech companies.',
    triggers: ['quality manager qmr', 'quality', 'manager', 'senior', 'responsible', 'person', 'healthtech'],
    instructions: `# Senior Quality Manager Responsible Person (QMR) for HealthTech and MedTech companies.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/quality-manager-qmr/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'quality-manager-qms-iso13485',
    category: 'aitmpl',
    description: 'ISO 13485 Quality Management System specialist for medical device companies.',
    triggers: ['quality manager qms iso13485', 'quality', 'manager', 'iso13485', 'management', 'system', 'specialist'],
    instructions: `# ISO 13485 Quality Management System specialist for medical device companies.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/quality-manager-qms-iso13485/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'railway-database',
    category: 'aitmpl',
    description: 'Add official Railway database services (Postgres, Redis, MySQL, MongoDB).',
    triggers: ['railway database', 'railway', 'database', 'official', 'services', 'postgres', 'redis'],
    instructions: `# Add official Railway database services (Postgres, Redis, MySQL, MongoDB).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/railway-database/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'railway-deploy',
    category: 'aitmpl',
    description: 'Deploy code to Railway using \'railway up\'.',
    triggers: ['railway deploy', 'railway', 'deploy'],
    instructions: `# Deploy code to Railway using 'railway up'.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/railway-deploy/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'railway-deployment',
    category: 'aitmpl',
    description: 'Manage Railway deployments - view logs, redeploy, restart, or remove deployments.',
    triggers: ['railway deployment', 'railway', 'deployment', 'manage', 'deployments', 'redeploy', 'restart'],
    instructions: `# Manage Railway deployments - view logs, redeploy, restart, or remove deployments.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/railway-deployment/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'railway-docs',
    category: 'aitmpl',
    description: 'Fetch up-to-date Railway documentation to answer questions accurately.',
    triggers: ['railway docs', 'railway', 'docs', 'fetch', 'up-to-date', 'documentation', 'answer'],
    instructions: `# Fetch up-to-date Railway documentation to answer questions accurately.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/railway-docs/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'railway-domain',
    category: 'aitmpl',
    description: 'Add, view, or remove domains for Railway services.',
    triggers: ['railway domain', 'railway', 'domain', 'remove', 'domains', 'services'],
    instructions: `# Add, view, or remove domains for Railway services.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/railway-domain/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'railway-environment',
    category: 'aitmpl',
    description: 'Query, stage, and apply configuration changes for Railway environments.',
    triggers: ['railway environment', 'railway', 'environment', 'query', 'stage', 'apply', 'configuration'],
    instructions: `# Query, stage, and apply configuration changes for Railway environments.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/railway-environment/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'railway-metrics',
    category: 'aitmpl',
    description: 'Query resource usage metrics for Railway services.',
    triggers: ['railway metrics', 'railway', 'metrics', 'query', 'resource', 'usage', 'services'],
    instructions: `# Query resource usage metrics for Railway services.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/railway-metrics/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'railway-new',
    category: 'aitmpl',
    description: 'Create Railway projects, services, and databases with proper configuration.',
    triggers: ['railway new', 'railway', 'projects', 'services', 'databases', 'proper', 'configuration'],
    instructions: `# Create Railway projects, services, and databases with proper configuration.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/railway-new/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'railway-projects',
    category: 'aitmpl',
    description: 'List, switch, and configure Railway projects.',
    triggers: ['railway projects', 'railway', 'projects', 'switch', 'configure'],
    instructions: `# List, switch, and configure Railway projects.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/railway-projects/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'railway-service',
    category: 'aitmpl',
    description: 'Check service status, rename services, change service icons, link services, or create services with Docker images.',
    triggers: ['railway service', 'railway', 'service', 'check', 'status', 'rename', 'services'],
    instructions: `# Check service status, rename services, change service icons, link services, or create services with Docker images.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/railway-service/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'railway-status',
    category: 'aitmpl',
    description: 'Check current Railway project status for this directory.',
    triggers: ['railway status', 'railway', 'status', 'check', 'current', 'project', 'directory'],
    instructions: `# Check current Railway project status for this directory.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/railway-status/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'railway-templates',
    category: 'aitmpl',
    description: 'Search and deploy services from Railway\'s template marketplace.',
    triggers: ['railway templates', 'railway', 'templates', 'search', 'deploy', 'services', 'template'],
    instructions: `# Search and deploy services from Railway's template marketplace.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/railway-templates/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'reference-list-builder',
    category: 'aitmpl',
    description: 'Format professional references properly and prepare reference materials.',
    triggers: ['reference list builder', 'reference', 'list', 'builder', 'format', 'professional', 'references'],
    instructions: `# Format professional references properly and prepare reference materials.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/reference-list-builder/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'regulatory-affairs-head',
    category: 'aitmpl',
    description: 'Senior Regulatory Affairs Manager expertise for HealthTech and MedTech companies.',
    triggers: ['regulatory affairs head', 'regulatory', 'affairs', 'head', 'senior', 'manager', 'expertise'],
    instructions: `# Senior Regulatory Affairs Manager expertise for HealthTech and MedTech companies.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/regulatory-affairs-head/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'remotion',
    category: 'aitmpl',
    description: 'Best practices and comprehensive guide for Remotion - programmatic video creation in React with animations, compositions, and media handling',
    triggers: ['remotion', 'remotion', 'practices', 'comprehensive', 'programmatic', 'video', 'creation'],
    instructions: `# Best practices and comprehensive guide for Remotion - programmatic video creation in React with animations, compositions, and media handling
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/remotion/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'remotion-best-practices',
    category: 'aitmpl',
    description: 'Best practices for Remotion - Video creation in React',
    triggers: ['remotion best practices', 'remotion', 'best', 'practices', 'video', 'creation', 'react'],
    instructions: `# Best practices for Remotion - Video creation in React
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/remotion-best-practices/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'resume-ats-optimizer',
    category: 'aitmpl',
    description: 'Optimize resumes for Applicant Tracking Systems, check ATS compatibility, and analyze keyword match.',
    triggers: ['resume ats optimizer', 'resume', 'optimizer', 'optimize', 'resumes', 'applicant', 'tracking'],
    instructions: `# Optimize resumes for Applicant Tracking Systems, check ATS compatibility, and analyze keyword match.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/resume-ats-optimizer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'resume-bullet-writer',
    category: 'aitmpl',
    description: 'Transform weak resume bullets into achievement-focused statements with metrics and impact.',
    triggers: ['resume bullet writer', 'resume', 'bullet', 'writer', 'transform', 'bullets', 'achievement-focused'],
    instructions: `# Transform weak resume bullets into achievement-focused statements with metrics and impact.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/resume-bullet-writer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'resume-formatter',
    category: 'aitmpl',
    description: 'Ensure ATS-friendly formatting and create clean, scannable layouts.',
    triggers: ['resume formatter', 'resume', 'formatter', 'ensure', 'ats-friendly', 'formatting', 'clean'],
    instructions: `# Ensure ATS-friendly formatting and create clean, scannable layouts.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/resume-formatter/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'resume-quantifier',
    category: 'aitmpl',
    description: 'Find opportunities to add metrics and estimate numbers when exact data is unavailable.',
    triggers: ['resume quantifier', 'resume', 'quantifier', 'opportunities', 'metrics', 'estimate', 'numbers'],
    instructions: `# Find opportunities to add metrics and estimate numbers when exact data is unavailable.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/resume-quantifier/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'resume-section-builder',
    category: 'aitmpl',
    description: 'Create targeted resume sections optimized for different experience levels and roles.',
    triggers: ['resume section builder', 'resume', 'section', 'builder', 'targeted', 'sections', 'optimized'],
    instructions: `# Create targeted resume sections optimized for different experience levels and roles.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/resume-section-builder/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'resume-tailor',
    category: 'aitmpl',
    description: 'Customize resume for specific job postings while maintaining truthfulness.',
    triggers: ['resume tailor', 'resume', 'tailor', 'customize', 'specific', 'postings', 'maintaining'],
    instructions: `# Customize resume for specific job postings while maintaining truthfulness.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/resume-tailor/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'resume-version-manager',
    category: 'aitmpl',
    description: 'Track different resume versions, maintain a master resume, and manage tailored variants.',
    triggers: ['resume version manager', 'resume', 'version', 'manager', 'track', 'different', 'versions'],
    instructions: `# Track different resume versions, maintain a master resume, and manage tailored variants.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/resume-version-manager/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'risk-management-specialist',
    category: 'aitmpl',
    description: 'Senior Risk Management specialist for medical device companies implementing ISO 14971 risk management throughout product lifecycle.',
    triggers: ['risk management specialist', 'risk', 'management', 'specialist', 'senior', 'medical', 'device'],
    instructions: `# Senior Risk Management specialist for medical device companies implementing ISO 14971 risk management throughout product lifecycle.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/risk-management-specialist/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'root-cause-pareto',
    category: 'aitmpl',
    description: 'Build a decision-grade Pareto for downtime, defects, complaints or delays - with unit-of-measure discipline, category hygiene, exposure normalization and a follow-up metric.',
    triggers: ['root cause pareto', 'root', 'cause', 'pareto', 'decision-grade', 'downtime', 'defects'],
    instructions: `# Build a decision-grade Pareto for downtime, defects, complaints or delays - with unit-of-measure discipline, category hygiene, exposure normalization and a follow-up metric.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/root-cause-pareto/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'salary-negotiation-prep',
    category: 'aitmpl',
    description: 'Research market rates, build negotiation strategy, and create counter-offer scripts.',
    triggers: ['salary negotiation prep', 'salary', 'negotiation', 'prep', 'research', 'market', 'rates'],
    instructions: `# Research market rates, build negotiation strategy, and create counter-offer scripts.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/salary-negotiation-prep/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'schema-markup',
    category: 'aitmpl',
    description: 'When the user wants to add, fix, or optimize schema markup and structured data on their site.',
    triggers: ['schema markup', 'schema', 'markup', 'optimize', 'structured'],
    instructions: `# When the user wants to add, fix, or optimize schema markup and structured data on their site.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/schema-markup/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'screenshot',
    category: 'aitmpl',
    description: 'Use when the user explicitly asks for a desktop or system screenshot (full screen, specific app or window, or a pixel region), or when tool-specific capture capabilities are unavailable and an OS-level capture is needed.',
    triggers: ['screenshot', 'screenshot', 'explicitly', 'desktop', 'system', 'screen', 'specific'],
    instructions: `# Use when the user explicitly asks for a desktop or system screenshot (full screen, specific app or window, or a pixel region), or when tool-specific capture capabilities are unavailable and an OS-level capture is needed.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/screenshot/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'scroll-experience',
    category: 'aitmpl',
    description: 'Expert in building immersive scroll-driven experiences - parallax storytelling, scroll animations, interactive narratives, and cinematic web experiences.',
    triggers: ['scroll experience', 'scroll', 'experience', 'expert', 'building', 'immersive', 'scroll-driven'],
    instructions: `# Expert in building immersive scroll-driven experiences - parallax storytelling, scroll animations, interactive narratives, and cinematic web experiences.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/scroll-experience/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'seo-audit',
    category: 'aitmpl',
    description: 'When the user wants to audit, review, or diagnose SEO issues on their site.',
    triggers: ['seo audit', 'audit', 'review', 'diagnose', 'issues'],
    instructions: `# When the user wants to audit, review, or diagnose SEO issues on their site.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/seo-audit/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'seo-fundamentals',
    category: 'aitmpl',
    description: 'SEO fundamentals, E-E-A-T, Core Web Vitals, and Google algorithm principles.',
    triggers: ['seo fundamentals', 'fundamentals', 'e-e-a-t', 'vitals', 'google', 'algorithm', 'principles'],
    instructions: `# SEO fundamentals, E-E-A-T, Core Web Vitals, and Google algorithm principles.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/seo-fundamentals/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'seo-optimizer',
    category: 'aitmpl',
    description: 'Search Engine Optimization specialist for content strategy, technical SEO, keyword research, and ranking improvements.',
    triggers: ['seo optimizer', 'optimizer', 'search', 'engine', 'optimization', 'specialist', 'content'],
    instructions: `# Search Engine Optimization specialist for content strategy, technical SEO, keyword research, and ranking improvements.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/seo-optimizer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'seoagent',
    category: 'aitmpl',
    description: 'Persistent SEO workflow for Claude Code — run a technical SEO audit, build a hub-and-spoke keyword strategy, write page-type-aware content briefs, and draft SEO-optimized articles, persisting every artifact to a .seoagent/ workspace so the work compounds across sessions.',
    triggers: ['seoagent', 'seoagent', 'persistent', 'workflow', 'claude', 'technical', 'audit'],
    instructions: `# Persistent SEO workflow for Claude Code — run a technical SEO audit, build a hub-and-spoke keyword strategy, write page-type-aware content briefs, and draft SEO-optimized articles, persisting every artifact to a .seoagent/ workspace so the work compounds across sessions.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/seoagent/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'session-handoff',
    category: 'aitmpl',
    description: 'Creates comprehensive handoff documents for seamless AI agent session transfers.',
    triggers: ['session handoff', 'session', 'handoff', 'comprehensive', 'documents', 'seamless', 'agent'],
    instructions: `# Creates comprehensive handoff documents for seamless AI agent session transfers.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/session-handoff/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'signup-flow-cro',
    category: 'aitmpl',
    description: 'When the user wants to optimize signup, registration, account creation, or trial activation flows.',
    triggers: ['signup flow cro', 'signup', 'flow', 'optimize', 'registration', 'account', 'creation'],
    instructions: `# When the user wants to optimize signup, registration, account creation, or trial activation flows.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/signup-flow-cro/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'skill-share',
    category: 'aitmpl',
    description: 'A skill that creates new Claude skills and automatically shares them on Slack using Rube for seamless team collaboration and skill discovery.',
    triggers: ['skill share', 'skill', 'share', 'claude', 'automatically', 'shares', 'slack'],
    instructions: `# A skill that creates new Claude skills and automatically shares them on Slack using Rube for seamless team collaboration and skill discovery.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/skill-share/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'slack-bot-builder',
    category: 'aitmpl',
    description: 'Build Slack apps using the Bolt framework across Python, JavaScript, and Java.',
    triggers: ['slack bot builder', 'slack', 'builder', 'framework', 'across', 'python', 'javascript'],
    instructions: `# Build Slack apps using the Bolt framework across Python, JavaScript, and Java.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/slack-bot-builder/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'social-content',
    category: 'aitmpl',
    description: 'When the user wants help creating, scheduling, or optimizing social media content for LinkedIn, Twitter/X, Instagram, TikTok, Facebook, or other platforms.',
    triggers: ['social content', 'social', 'content', 'creating', 'scheduling', 'optimizing', 'media'],
    instructions: `# When the user wants help creating, scheduling, or optimizing social media content for LinkedIn, Twitter/X, Instagram, TikTok, Facebook, or other platforms.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/social-content/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'spreadsheet',
    category: 'aitmpl',
    description: 'Use when tasks involve creating, editing, analyzing, or formatting spreadsheets (`.xlsx`, `.csv`, `.tsv`) using Python (`openpyxl`, `pandas`), especially when formulas, references, and formatting need to be preserved and verified.',
    triggers: ['spreadsheet', 'spreadsheet', 'tasks', 'involve', 'creating', 'editing', 'analyzing'],
    instructions: `# Use when tasks involve creating, editing, analyzing, or formatting spreadsheets (\`.xlsx\`, \`.csv\`, \`.tsv\`) using Python (\`openpyxl\`, \`pandas\`), especially when formulas, references, and formatting need to be preserved and verified.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/spreadsheet/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'tailwind-patterns',
    category: 'aitmpl',
    description: 'Tailwind CSS v4 principles. CSS-first configuration, container queries, modern patterns, design token architecture.',
    triggers: ['tailwind patterns', 'tailwind', 'patterns', 'principles', 'css-first', 'configuration', 'container'],
    instructions: `# Tailwind CSS v4 principles. CSS-first configuration, container queries, modern patterns, design token architecture.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/tailwind-patterns/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'tech-resume-optimizer',
    category: 'aitmpl',
    description: 'Optimize resumes for software engineering, product management, and technical roles.',
    triggers: ['tech resume optimizer', 'tech', 'resume', 'optimizer', 'optimize', 'resumes', 'software'],
    instructions: `# Optimize resumes for software engineering, product management, and technical roles.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/tech-resume-optimizer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'telegram-mini-app',
    category: 'aitmpl',
    description: 'Expert in building Telegram Mini Apps (TWA) - web apps that run inside Telegram with native-like experience.',
    triggers: ['telegram mini app', 'telegram', 'mini', 'expert', 'building', 'inside', 'native-like'],
    instructions: `# Expert in building Telegram Mini Apps (TWA) - web apps that run inside Telegram with native-like experience.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/telegram-mini-app/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'templates',
    category: 'aitmpl',
    description: 'Project scaffolding templates for new applications.',
    triggers: ['templates', 'templates', 'project', 'scaffolding', 'applications'],
    instructions: `# Project scaffolding templates for new applications.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/templates/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'trigger-dev',
    category: 'aitmpl',
    description: 'Trigger.dev expert for background jobs, AI workflows, and reliable async execution with excellent developer experience and TypeScript-first design.',
    triggers: ['trigger dev', 'trigger', 'expert', 'background', 'workflows', 'reliable', 'async'],
    instructions: `# Trigger.dev expert for background jobs, AI workflows, and reliable async execution with excellent developer experience and TypeScript-first design.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/trigger-dev/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'twilio-communications',
    category: 'aitmpl',
    description: 'Build communication features with Twilio: SMS messaging, voice calls, WhatsApp Business API, and user verification (2FA).',
    triggers: ['twilio communications', 'twilio', 'communications', 'communication', 'features', 'messaging', 'voice'],
    instructions: `# Build communication features with Twilio: SMS messaging, voice calls, WhatsApp Business API, and user verification (2FA).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/twilio-communications/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ui-design-system',
    category: 'aitmpl',
    description: 'UI design system toolkit for Senior UI Designer including design token generation, component documentation, responsive design calculations, and developer handoff tools.',
    triggers: ['ui design system', 'design', 'system', 'toolkit', 'senior', 'designer', 'including'],
    instructions: `# UI design system toolkit for Senior UI Designer including design token generation, component documentation, responsive design calculations, and developer handoff tools.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/ui-design-system/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'ux-researcher-designer',
    category: 'aitmpl',
    description: 'UX research and design toolkit for Senior UX Designer/Researcher including data-driven persona generation, journey mapping, usability testing frameworks, and research synthesis.',
    triggers: ['ux researcher designer', 'researcher', 'designer', 'research', 'design', 'toolkit', 'senior'],
    instructions: `# UX research and design toolkit for Senior UX Designer/Researcher including data-driven persona generation, journey mapping, usability testing frameworks, and research synthesis.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/ux-researcher-designer/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'video-downloader',
    category: 'aitmpl',
    description: 'Downloads videos from YouTube and other platforms for offline viewing, editing, or archival.',
    triggers: ['video downloader', 'video', 'downloader', 'downloads', 'videos', 'youtube', 'platforms'],
    instructions: `# Downloads videos from YouTube and other platforms for offline viewing, editing, or archival.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/video-downloader/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'viral-generator-builder',
    category: 'aitmpl',
    description: 'Expert in building shareable generator tools that go viral - name generators, quiz makers, avatar creators, personality tests, and calculator tools.',
    triggers: ['viral generator builder', 'viral', 'generator', 'builder', 'expert', 'building', 'shareable'],
    instructions: `# Expert in building shareable generator tools that go viral - name generators, quiz makers, avatar creators, personality tests, and calculator tools.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/viral-generator-builder/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'wealthville-pool-scoring',
    category: 'aitmpl',
    description: 'Score DeFi liquidity pools before providing liquidity.',
    triggers: ['wealthville pool scoring', 'wealthville', 'pool', 'scoring', 'score', 'liquidity', 'pools'],
    instructions: `# Score DeFi liquidity pools before providing liquidity.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/wealthville-pool-scoring/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'web-design-guidelines',
    category: 'aitmpl',
    description: 'Review UI code for Web Interface Guidelines compliance.',
    triggers: ['web design guidelines', 'design', 'guidelines', 'review', 'interface', 'compliance'],
    instructions: `# Review UI code for Web Interface Guidelines compliance.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/web-design-guidelines/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'weekly-ops-report',
    category: 'aitmpl',
    description: 'Turn raw operational data into a weekly management report that answers exactly three questions - what changed, where is it concentrated, what needs a decision.',
    triggers: ['weekly ops report', 'weekly', 'report', 'operational', 'management', 'answers', 'exactly'],
    instructions: `# Turn raw operational data into a weekly management report that answers exactly three questions - what changed, where is it concentrated, what needs a decision.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/weekly-ops-report/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'workflow-automation',
    category: 'aitmpl',
    description: 'Workflow automation is the infrastructure that makes AI agents reliable.',
    triggers: ['workflow automation', 'workflow', 'automation', 'infrastructure', 'agents', 'reliable'],
    instructions: `# Workflow automation is the infrastructure that makes AI agents reliable.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/workflow-automation/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'writing-clearly-and-concisely',
    category: 'aitmpl',
    description: 'Use when writing prose humans will read—documentation, commit messages, error messages, explanations, reports, or UI text.',
    triggers: ['writing clearly and concisely', 'writing', 'clearly', 'concisely', 'prose', 'humans', 'documentation'],
    instructions: `# Use when writing prose humans will read—documentation, commit messages, error messages, explanations, reports, or UI text.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/writing-clearly-and-concisely/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'xlsx-official',
    category: 'aitmpl',
    description: 'Use this skill any time a spreadsheet file is the primary input or output.',
    triggers: ['xlsx official', 'xlsx', 'official', 'spreadsheet', 'primary', 'input', 'output'],
    instructions: `# Use this skill any time a spreadsheet file is the primary input or output.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/xlsx-official/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'yeet',
    category: 'aitmpl',
    description: 'Use only when the user explicitly asks to stage, commit, push, and open a GitHub pull request in one flow using the GitHub CLI (`gh`).',
    triggers: ['yeet', 'yeet', 'explicitly', 'stage', 'commit', 'github'],
    instructions: `# Use only when the user explicitly asks to stage, commit, push, and open a GitHub pull request in one flow using the GitHub CLI (\`gh\`).
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/yeet/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'zapier-make-patterns',
    category: 'aitmpl',
    description: 'No-code automation democratizes workflow building.',
    triggers: ['zapier make patterns', 'zapier', 'make', 'patterns', 'no-code', 'automation', 'democratizes'],
    instructions: `# No-code automation democratizes workflow building.
1. Follow this skill's full procedure before writing code or reporting results.
2. Map every upstream tool/path to its Nexus equivalent (see the adaptation notes in the full text).
3. Verify with \`npx tsc --noEmit\` + \`npm run build\` (site) or ktlint / Android Lint (app) before reporting done.
4. Free models only; no keys or secrets in code, logs, or chat.
5. Full verbatim text: server/agent/skills/aitmpl/zapier-make-patterns/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'bd-shop-frontend',
    category: 'design',
    description: 'Complete multi-page Bangladeshi online shop (front-end only): persistent cart, COD order form, WhatsApp orders, manual bKash/Nagad, SEO pack per page.',
    triggers: ['shop', 'দোকান', 'store', 'ecommerce', 'e-commerce', 'cart', 'কার্ট', 'order', 'অর্ডার', 'cod', 'cash on delivery', 'bkash', 'bikash', 'nagad', 'whatsapp order', 'online shop'],
    instructions: `# BD Shop Frontend Skill — complete multi-page shop, front-end only (no backend, no Firebase in this phase).
1. PAGES (one file each, TargetFile projects/<sessionId>/<page>.html): index.html (home + featured products), products.html (search + category filter + sort by price/name), cart.html (quantity +/- , remove, totals), checkout.html (COD order form), order-success.html (order confirmation from localStorage), contact.html (shop info + WhatsApp button). Shared shop.js (cart + config + orders) and shop.css (shared styles) — every page links them with ./shop.js and ./shop.css. Navigation links every page to every other page.
2. SHOP_CONFIG lives in shop.js: whatsappNumber, bkashNumber, nagadNumber, deliveryDhaka (60), deliveryOutside (120), freeDeliveryOver (1000), slug. Defaults are EMPTY strings for the numbers — the shop owner fills them in (the setup notes in the code say where). NEVER hardcode or invent a phone/payment number, and NEVER ship a fake number. When a number is empty, that payment/order option shows a clear "not set yet" note instead of a dead link.
3. CART (localStorage, key shop-cart-<slug>-v1, items {id, name, price, qty}): add / setQty / remove / clear, subtotal + count. A refresh must NOT empty the cart — load from localStorage on every page. Orders save to localStorage history (key shop-orders-<slug>-v1) and the latest order to shop-last-order-<slug>-v1.
4. COD ORDER FORM (checkout.html): fields name, BD phone, address, area (Dhaka / outside Dhaka), payment radio COD / bKash / Nagad. Validate before placing: name non-empty, phone matches 01XXXXXXXXX (11 digits, starts with 01), address non-empty, area selected. bKash/Nagad show the owner's number + transaction-ID field ONLY when selected, and the transaction ID is required then. Delivery charge: subtotal >= 1000 is free; Dhaka 60; outside Dhaka 120.
5. WHATSAPP ORDER: on placing an order, build the message — order id ORD-YYYYMMDD-XXXX, item lines (name x qty = amount), subtotal, delivery, total, customer name, phone, address, area, payment method (+ transaction ID when bKash/Nagad). Open https://wa.me/<whatsappNumber>?text=<encoded message>. If whatsappNumber is empty, show the setup note and do NOT open a link. After placing, go to order-success.html which reads the latest order from localStorage.
6. SEO PACK ON EVERY PAGE: <title>, meta description, og:title + og:description + og:type. Exactly one <h1> per page. Every <img> has alt text. 360px mobile-first, no horizontal overflow. No placeholder text, no lorem text, no fake products — every control actually works.
7. PRODUCT IMAGES (mirrors bd-media-frontend rules 2–3): use real product photos only — the owner's own photos, or Unsplash photos with a real URL (images.unsplash.com/photo-<id>?auto=format&fit=crop&w=<w>&h=<h>&q=80). NEVER invent a photo URL and NEVER use a broken/placeholder image. Every product <img> has real Bengali alt text, srcset with 400w / 800w / 1200w of the same crop + sizes, width + height matching the real crop, and loading="lazy" decoding="async" (except the hero/first image, which may use loading="eager"). No image asset over 500 KB.`
  },
  {
    name: 'bd-blog-frontend',
    category: 'design',
    description: 'Complete multi-page Bangladeshi blog (front-end only): on-device post editor, on-site search, BN/EN toggle, RSS feed, on-device comments.',
    triggers: ['blog', 'ব্লগ', 'post', 'পোস্ট', 'article', 'লেখা', 'লেখক', 'diary', 'ডায়েরি', 'rss', 'comment', 'মন্তব্য', 'search', 'খোঁজ', 'language', 'ভাষা', 'bangla', 'english', 'ইংরেজি', 'content site'],
    instructions: `# BD Blog Frontend Skill — complete multi-page blog, front-end only (no backend, no Firebase in this phase).
1. PAGES (one file each, TargetFile projects/<sessionId>/<page>.html): index.html (home + latest posts + search box), blog.html (all posts + category filter + search), post.html (single post via ?slug= + comments), search.html (results via ?q=), editor.html (owner post editor), about.html (author). Shared blog.js (posts + comments + search + language) and blog.css (shared styles) — every page links them with ./blog.js and ./blog.css. Navigation links every page to every other page.
2. BLOG_CONFIG lives in blog.js: slug, blogName, description, baseUrl, defaultLang ('bn'). baseUrl is the public site address for RSS links — EMPTY by default. With no base URL the server generates no rss.xml — but the blog template ships its own rss.xml (relative links, resolved against the feed URL via xml:base), so the feed link stays live; when a base URL exists the generated feed (absolute links) overwrites the shipped one. NEVER hardcode or invent a phone/payment number, and NEVER ship a fake number.
3. POSTS (localStorage, key blog-posts-<slug>-v1, items {id, slug, title, cat, date, emoji, excerpt, body}): the seed posts are the site's real posts — write them as real Bengali text about the site's topic, never lorem. add / update / delete / list, newest first by date. Slugs come from the title (slugify, Bengali letters kept) and MUST stay unique (append -2, -3) and STABLE on edit (never change a slug after publishing — links break). Validate before saving: title and body non-empty, category non-empty, date YYYY-MM-DD. The owner edits posts in editor.html on the device itself; edits live in localStorage until the next publish.
4. POSTS.JSON + RSS: write posts.json in the session dir FIRST (before the pages) with the same seed posts as blog.js — the two copies must always match. The server generates rss.xml from posts.json at deploy time (best-effort, needs a public base URL) and the blog pages link it (<link rel="alternate" type="application/rss+xml">). When posts change through the builder, rewrite posts.json AND re-deploy any .html page so the feed refreshes. Tell the owner in editor.html that on-device edits reach the RSS feed on the next publish.
5. ON-SITE SEARCH (search.html + header boxes): client-side, no server, no key. searchPosts(q) matches title + excerpt + body + category (case-insensitive). An EMPTY query returns NO results (show the "type a word" prompt instead). Results link to post.html?slug=<slug>. A search box on index/blog pages navigates to search.html?q=<query>.
6. BN/EN LANGUAGE TOGGLE: every page has a language button in the header. UI strings live in the STRINGS dictionary (bn + en) — all nav labels, buttons, form labels, empty states and notes exist in BOTH languages. Apply with data-i18n / data-i18n-ph attributes, update document.documentElement.lang, persist the choice in localStorage (key blog-lang-<slug>-v1), default Bengali. Post content itself stays in the language the owner wrote it.
7. COMMENTS (post.html): on-device only — name + text, stored in localStorage (key blog-comments-<slug>-v1, per post slug). Validate: name and text non-empty, text at most 500 characters, post must exist. Render every comment HTML-escaped (never inject raw owner/visitor text). Say plainly on the page that comments live on this device only and nobody else can see them. The owner can delete a comment on the same device.
8. SEO PACK ON EVERY PAGE: <title>, meta description, og:title + og:description + og:type, RSS <link rel="alternate">. Exactly one <h1> per page. Every <img> has alt text. 360px mobile-first, no horizontal overflow. No placeholder text, no lorem text, no fake content — every control actually works.`
  },
  {
    name: 'bd-business-frontend',
    category: 'design',
    description: 'Complete multi-page Bangladeshi service business (front-end only): working contact forms (WhatsApp/mailto/on-device + CSV export), booking with slots, on-device admin with passcode, keyless map embed, share buttons.',
    triggers: ['business', 'ব্যবসা', 'booking', 'বুকিং', 'appointment', 'অ্যাপয়েন্টমেন্ট', 'form', 'ফর্ম', 'contact', 'যোগাযোগ', 'enquiry', 'জিজ্ঞাসা', 'admin', 'অ্যাডমিন', 'dashboard', 'map', 'মানচিত্র', 'share', 'শেয়ার', 'salon', 'সেলুন', 'parlour', 'পার্লার', 'tuition', 'টিউশন', 'clinic', 'ক্লিনিক', 'restaurant', 'রেস্টুরেন্ট', 'service', 'সার্ভিস'],
    instructions: `# BD Business Frontend Skill — complete multi-page service business, front-end only (no backend, no Firebase in this phase, no payment gateway).
1. PAGES (one file each, TargetFile projects/<sessionId>/<page>.html): index.html (home + services + hours + map + share), booking.html (service + date + slot picker + form), booking-success.html (confirmation from localStorage + cancel), contact.html (enquiry form + WhatsApp + mailto + map), admin.html (passcode gate + bookings + enquiries + CSV export). Shared business.js (enquiries + bookings + admin + map + share) and business.css (shared styles) — every page links them with ./business.js and ./business.css. Navigation links every page to every other page.
2. BIZ_CONFIG lives in business.js: slug, businessName, whatsappNumber, email, address, mapEmbedUrl, openHour (10), closeHour (20), closedWeekday (5 = Friday). The numbers/URLs/email are EMPTY by default — the owner fills them in (the setup notes in the code say where). NEVER hardcode or invent a phone/email/payment number, and NEVER ship a fake number. When a number is empty, that send option shows a clear "not set yet" note instead of a dead link.
3. FORMS / ENQUIRIES (localStorage, key biz-enquiries-<slug>-v1, items {id, name, phone, subject, message, status, createdAt}): validate before saving — name non-empty, message non-empty (at most 1000 chars), phone OPTIONAL but when given must match 01XXXXXXXXX (11 digits, starts with 01). After saving, offer WhatsApp (wa.me link with the enquiry message) and mailto (subject + body) — only when the owner's number/email is set. Export CSV (quoted fields, Bengali headers). Say plainly on the page that enquiries live on this device only.
4. BOOKING (localStorage, key biz-bookings-<slug>-v1, items {id, serviceId, serviceName, price, date, slot, name, phone, note, status, createdAt}): services come from the SERVICES list (id, name, price in taka, durationMin, cat, emoji) — write them as the business's real services, never lorem. Slots are hourly from openHour to closeHour-1 on open days (closedWeekday has NO slots). Validate before booking: service exists, date is YYYY-MM-DD and NOT in the past, slot is free (a slot taken by a non-cancelled booking is never offered), name non-empty, phone matches 01XXXXXXXXX. Booking id is BK-YYYYMMDD-XXXX (same pattern as the shop's ORD- ids). The latest booking is also saved to biz-last-booking-<slug>-v1 for the confirmation page. Cancel sets status 'cancelled' (the slot frees up); reschedule re-validates the new date/slot (the booking's own current slot does not count as taken). Statuses: new / done / cancelled. After saving, offer the booking SEND links on booking-success.html — WhatsApp (wa.me link with the booking details) and mailto when the owner's number/email is set (buildBookingWhatsAppMessage / bookingWhatsAppUrl / bookingMailto); when neither is set, say plainly the booking lives on this device only and the customer must phone the shop. The success page must never promise a confirmation call the shop cannot make.
5. ADMIN (admin.html, on-device only): the owner sets a passcode on first use (at least 4 characters, stored in localStorage key biz-admin-pass-<slug>-v1 — a device lock, NOT real security; say so on the page). Without the passcode the lists never render. The admin sees bookings (sorted by date + slot) and enquiries, marks each done, deletes enquiries, cancels bookings, and downloads both lists as CSV. Never ship a hardcoded or demo passcode.
6. MAP EMBED (D4): keyless iframe embeds ONLY — OpenStreetMap export/embed.html or Google Maps embed (www.google.com/maps/embed, or www.google.com/maps with output=embed; maps.google.com also works). Validate the URL against that allowlist and reject everything else (including plain google.com/maps links and image URLs) — never fake a map with a static image, and never require an API key. When mapEmbedUrl is empty, show the "not set yet" note with where to paste the embed link.
7. SHARE (D5): share buttons for Facebook (sharer.php), WhatsApp (wa.me/?text=), Messenger (fb-messenger:// deep link — opens the Messenger app on phones, say so on the page), X (intent/tweet), plus copy-link. Use navigator.share when the browser offers it, clipboard next, plain links as the fallback. NEVER show a fake share count.
8. SEO PACK ON EVERY PAGE: <title>, meta description, og:title + og:description + og:type. Exactly one <h1> per page. Every <img> has alt text. 360px mobile-first, no horizontal overflow. No placeholder text, no lorem text, no fake content — every control actually works.`
  },
  {
    name: 'bd-media-frontend',
    category: 'design',
    description: 'Complete multi-page Bangladeshi photo gallery + reusable section library (front-end only): responsive images, keyboard lightbox, dark/light theme, video facade, accessibility + performance rules the verify step enforces.',
    triggers: ['gallery', 'গ্যালারি', 'lightbox', 'লাইটবক্স', 'photo', 'ছবি', 'image', 'ইমেজ', 'optimize', 'অপ্টিমাইজ', 'accessibility', 'performance', 'media', 'মিডিয়া', 'video', 'ভিডিও', 'dark', 'theme', 'থিম', 'section', 'সেকশন', 'hero', 'testimonial', 'pricing', 'faq'],
    instructions: `# BD Media Frontend Skill — gallery + section library, front-end only (no backend, no Firebase in this phase).
1. PAGES (one file each, TargetFile projects/<sessionId>/<page>.html): index.html (home + featured photos), gallery.html (category filter + grid + lightbox), about.html (about the gallery). Shared gallery.js (grid + lightbox + filter + theme) and gallery.css (shared styles, light/dark variables) — every page links them with ./gallery.js and ./gallery.css. Navigation links every page to every other page.
2. PHOTOS: use real photos only — the owner's own photos, or Unsplash photos with a real URL (images.unsplash.com/photo-<id>?auto=format&fit=crop&w=<w>&h=<h>&q=80). NEVER invent a photo URL and NEVER use a broken/placeholder image. Every photo has real Bengali alt text + a real caption + a category (পাহাড় / বন / সমুদ্র / প্রকৃতি — or the site's own categories).
3. RESPONSIVE IMAGES (every <img>, no exceptions): srcset with 400w / 800w / 1200w of the same crop + sizes="(max-width: 600px) 400px, (max-width: 1000px) 800px, 1200px"; width + height matching the real crop (fit=crop makes them exact) so the layout never shifts; loading="lazy" decoding="async" on every image except the hero/first image, which may use loading="eager". No image asset over 500 KB, no page over 1 MB total — the verify step fails the page otherwise.
4. LIGHTBOX (gallery.html): clicking a thumbnail opens a dialog (role="dialog" aria-modal="true" with a label). Keyboard: ArrowRight/ArrowLeft move to the next/previous photo, Escape closes, Tab is trapped inside the dialog while open, and closing returns focus to the thumbnail that opened it. The caption shows the photo's caption + position (n/N). A <noscript> fallback lists the same photos as plain figures so the page still works without JavaScript.
5. DARK / LIGHT THEME: a toggle button in the header (aria-label + aria-pressed). Colours live in CSS variables on :root and [data-theme="dark"]; the choice persists in localStorage (key gallery-theme-v1) and the default follows prefers-color-scheme. A tiny inline script in <head> applies the saved theme before first paint so the page never flashes the wrong theme.
6. SECTION LIBRARY: compose sites from the reusable sections (hero, features, testimonials, pricing, FAQ, footer, CTA, video) instead of inventing one-off markup — each already satisfies the image/a11y/perf rules below. TESTIMONIALS: use them ONLY when the owner gives real customer words — never invent a quote; with no real words, omit the section. PRICING: use the business's real prices. VIDEO: the facade pattern only — a thumbnail button that swaps in the YouTube iframe on click (title attribute on the iframe, youtube-nocookie.com); the video ID stays EMPTY until the owner gives a real one, and an empty ID shows an honest "not set yet" note, never a fake video.
7. ACCESSIBILITY (the verify step fails the page otherwise): <html lang="bn"> on every page; exactly one <h1> per page; every <img> has alt; every <input>/<select>/<textarea> has a <label> (a <label for=id>, a wrapping <label>, or aria-label); every <button> has an accessible name; body text vs background contrast at least WCAG AA 4.5:1 whenever both colours are declared in CSS.
8. PERFORMANCE (the verify step reports numbers, and fails the page in multi-page mode otherwise): total page weight under 1 MB (HTML + local assets); no synchronous third-party <script src> in <head> (Tailwind Play CDN is the one exception — add defer to anything else); images carry dimensions + lazy loading (rule 3).
9. SEO PACK ON EVERY PAGE: <title>, meta description, og:title + og:description + og:type. Exactly one <h1> per page. Every <img> has alt text. 360px mobile-first, no horizontal overflow. No placeholder text, no lorem text, no fake content — every control actually works.`
  },
  {
    name: 'motion-brew-components',
    category: 'design',
    description: 'Real animated React components from Motion Brew (100 free, MIT): buttons, cards, menus, charts, galleries, text effects — each a single .tsx file, Tailwind v4 + Motion/GSAP. Use these instead of hand-rolling animations in React builds.',
    triggers: ['animation', 'animated', 'animate', 'motion', 'motion brew', 'অ্যানিমেশন', 'micro-interaction', 'micro interaction', 'spring', 'blur text', 'magnetic button', 'hold to confirm', 'tilt card', 'pill tabs', 'liquid tabs', 'text effect', 'animated button', 'animated card', 'animated chart', 'animated menu', 'animated gallery'],
    instructions: `# Motion Brew Components Skill — real animated React components, front-end only.
Motion Brew (https://motion-brew.com) is a FREE library of 100 animated React components, MIT licensed for personal + commercial use, no key, no account, no paywall. Each component is ONE self-contained .tsx file (its cn() helper included). PROVEN to work in a builder React project (2026-12-03: Vite 6 + React 19 + Tailwind v4, motion installed via install_applet_package, blur-text + magnetic-button fetched live, tsc clean, vite build clean, builder verify passed, animation rendered in headless Chromium).
1. WHEN TO USE: a React/TSX build where the user asks for animation — animated buttons/cards/menus/charts/galleries/text (or "motion", "অ্যানিমেশন"). Use the REAL components below — NEVER hand-write an approximation of one, and NEVER invent a component that does not exist.
2. CATEGORIES (pick the closest real slug; the full catalogue is at https://motion-brew.com and via the free MCP server https://motion-brew.com/mcp — search_components / list_components / get_component): CARDS: add-card, aura-card, tilt-card, pricing-card, profile-card, team-member-card, metal-card-stack, liquid-card, particle-card, globe-card. FORMS: ai-prompt-input, auth-card, file-drop, otp-code, payment-form, search-modal, voice-prompt. MENUS/TABS/NAV: account-menu, action-menu, blur-accordion, liquid-tabs, pill-tabs, sidebar-nav, tab-bar. BUTTONS: bell-toggle, download-button, fuse-button, hold-to-confirm, magnetic-button, slide-commit. CHARTS/DASHBOARD: activity-grid, calendar-agenda, goal-gauge, mix-chart, quota-gauge, range-chart. TEXT: blur-text, backspace-text, binary-text, annotation-text. GALLERIES/CAROUSELS + BACKGROUNDS/SHADERS + TOASTS/BANNERS: fetch the list from the site when unsure — do not guess a slug.
3. FETCH THE REAL FILE (never write one from memory): FIRST try webFetch GET https://motion-brew.com/r/<slug>.tsx (e.g. https://motion-brew.com/r/blur-text.tsx). If that fails, fetch https://raw.githubusercontent.com/easiblu/motion-brew-components/main/components/<slug>.tsx. Save the returned file VERBATIM as projects/<session>/src/components/<slug>.tsx — do not retype it, do not trim it, do not change its imports. If the slug 404s on both URLs, it does not exist: pick another real slug from step 2, never invent one. Each file's header comment states what it needs.
4. DEPS BEFORE IMPORT: read the file's import lines FIRST, then call install_applet_package with exactly the packages it needs — BEFORE writing any file that imports them. Always: motion (for motion/react), clsx, tailwind-merge. Add gsap ONLY if the file imports gsap; add three / @react-three/fiber ONLY if it imports three.js. React itself is already a project dependency. A component that lands without its dep is a broken build — the verify step will fail it, so install first.
5. TAILWIND v4 ONLY: Motion Brew components need Tailwind CSS v4 in the session project (set it up per the tailwind-v4 skill: @tailwindcss/vite plugin + @import "tailwindcss" in src/index.css). React/TSX builds ONLY — single-file HTML builds using the Tailwind Play CDN CANNOT use these components (they are .tsx, not HTML).
6. USE IT LIKE ANY COMPONENT: import it from ./components/<slug> (e.g. import { BlurText } from './components/blur-text.tsx') and render it with real content (the owner's real words, prices, names — never fake text). Keep the component's reduced-motion behaviour intact (it already shows content at once for reduced-motion users). 360px mobile-first, no horizontal overflow — the component's own classes already comply, do not wrap it in a fixed-width container.
7. VERIFY: after writing, the normal verify pipeline runs (tsc + vite build + verify_live_preview) — fix any missing-dep or import error it reports, max 3 repair rounds, before finishing.`
  },
  // --- Matt Pocock engineering skills (github.com/mattpocock/skills) ---
  {
    name: 'pocock-tdd',
    category: 'pocock',
    description: 'Test-driven development loop at pre-agreed seams using vertical slices and tracer bullets.',
    triggers: ['tdd', 'test-driven development', 'red-green-refactor', 'unit tests', 'integration test', 'vertical slice', 'tracer bullet'],
    instructions: `# Pocock TDD
1. Work in vertical slices (red -> green -> repeat) through public seams, never implementation-coupled mocks or tautological assertions.
2. Full verbatim text: server/agent/skills/pocock/tdd/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pocock-diagnosing-bugs',
    category: 'pocock',
    description: 'Systematic bug diagnosis: trace backward from symptom to root cause, state invariants, never shotgun-debug.',
    triggers: ['diagnose', 'diagnosing bugs', 'root cause', 'stack trace', 'debug failure', 'investigate bug', 'repro'],
    instructions: `# Pocock Diagnosing Bugs
1. Reproduce first, inspect the failing boundary cleanly, isolate root cause before patching, and verify the invariant.
2. Full verbatim text: server/agent/skills/pocock/diagnosing-bugs/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pocock-code-review',
    category: 'pocock',
    description: 'Structured code review checklist covering correctness, boundaries, type safety, tests, and maintainability.',
    triggers: ['code review', 'review changes', 'pr review', 'audit diff'],
    instructions: `# Pocock Code Review
1. Review behavior at public interfaces, error paths, edge cases, and security boundaries before approving.
2. Full verbatim text: server/agent/skills/pocock/code-review/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pocock-implement',
    category: 'pocock',
    description: 'Implement a spec or ticket with TDD seams, typecheck cadence, single-test runs, and final code review.',
    triggers: ['implement spec', 'implement feature'],
    instructions: `# Pocock Implement
1. Implement in vertical slices, verify typecheck and targeted tests after edits, and run code-review at completion.
2. Full verbatim text: server/agent/skills/pocock/implement/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pocock-improve-codebase-architecture',
    category: 'pocock',
    description: 'Identify shallow wrappers and refactor toward deep modules with small, stable interfaces.',
    triggers: ['deep module', 'shallow wrapper', 'improve architecture', 'refactor module'],
    instructions: `# Pocock Improve Codebase Architecture
1. Replace fragmented shallow wrappers with cohesive deep modules behind clean, testable interfaces.
2. Full verbatim text: server/agent/skills/pocock/improve-codebase-architecture/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pocock-grill-with-docs',
    category: 'pocock',
    description: 'Audit an implementation plan or design spec thoroughly against docs before coding.',
    triggers: ['grill docs', 'clarify spec', 'architecture questions'],
    instructions: `# Pocock Grill With Docs
1. Stress-test architectural assumptions against documentation and constraints before writing code.
2. Full verbatim text: server/agent/skills/pocock/grill-with-docs/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pocock-domain-modeling',
    category: 'pocock',
    description: 'Model domain entities, discriminated unions, invalid-state elimination, and ubiquitous language.',
    triggers: ['domain model', 'domain modeling', 'ubiquitous language', 'state machine', 'bounded context'],
    instructions: `# Pocock Domain Modeling
1. Make illegal states unrepresentable with discriminated unions and strict boundary validation.
2. Full verbatim text: server/agent/skills/pocock/domain-modeling/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pocock-to-spec',
    category: 'pocock',
    description: 'Turn the current conversation into a spec and save it as a file: no interview, just synthesis of what was already discussed.',
    triggers: ['to-spec', 'write a spec', 'create a spec', 'spec document', 'user stories', 'implementation decisions'],
    instructions: `# Pocock To Spec
1. Synthesize the conversation into a spec file (no interview) using the template in the full text; confirm test seams with the user first.
2. Full verbatim text: server/agent/skills/pocock/to-spec/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pocock-to-tickets',
    category: 'pocock',
    description: 'Break a spec or plan into tracer-bullet tickets with blocking edges, one file per ticket next to the spec.',
    triggers: ['to-tickets', 'write tickets', 'break into tickets', 'split into tickets', 'tracer bullet', 'blocking edges', 'ticket breakdown'],
    instructions: `# Pocock To Tickets
1. Break the spec into vertical-slice tickets with blocking edges, quiz the user on granularity, then publish one file per ticket next to the spec.
2. Full verbatim text: server/agent/skills/pocock/to-tickets/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pocock-implement-spec',
    category: 'pocock',
    description: 'Implement a spec and its tickets on one integration branch, one worker agent per ticket, TDD per ticket, code review at the end.',
    triggers: ['implement spec', 'implement-spec', 'implement tickets', 'integration branch', 'task graph'],
    instructions: `# Pocock Implement Spec
1. Work the ticket task graph on a single integration branch with one worker agent per ticket, TDD per ticket, and code review when all tickets are done.
2. Full verbatim text: server/agent/skills/pocock/implement-spec/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pocock-research',
    category: 'pocock',
    description: 'Investigate a question against high-trust primary sources and capture the findings as a Markdown file.',
    triggers: ['primary sources', 'research this', 'gather docs'],
    instructions: `# Pocock Research
1. Delegate the question to a background worker agent that checks primary sources only and writes cited findings to one Markdown file.
2. Full verbatim text: server/agent/skills/pocock/research/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'pocock-grilling',
    category: 'pocock',
    description: 'Grill the user relentlessly about a plan, decision, or idea until shared understanding is reached, working a design tree in rounds.',
    triggers: ['grilling', 'grill me', 'stress-test', 'stress test', 'design tree', 'relentless interview', 'poke holes'],
    instructions: `# Pocock Grilling
1. Interview the user in rounds across the design tree frontier, one recommended answer per question, until every branch is settled and confirmed.
2. Full verbatim text: server/agent/skills/pocock/grilling/SKILL.md — read it with view_file before following this skill.`
  },
  // --- Addy Osmani agent skills (github.com/addyosmani/agent-skills, MIT) ---
  // DEFINE → SHIP lifecycle, Gemini-native. Only the six that fit the
  // site's planner/coder/reviewer/tester team and have no Nexus
  // equivalent: the rest of the pack (TDD, code review, debugging,
  // git workflow, CI/CD, security, performance, accessibility, frontend
  // UI, docs/ADRs, API design) duplicates pocock / workflow / aitmpl
  // skills already in this registry, and the MCP-only browser-testing
  // skill has no Nexus equivalent. Commands (/spec, /plan, /build,
  // /test, /review, /ship, ...) are not installed: the site has no
  // slash-command system; the phases live in the skill bodies.
  {
    name: 'idea-refine',
    category: 'addyosmani',
    description: 'Refines raw ideas into sharp, actionable concepts through structured divergent and convergent thinking. Use when an idea is still vague, when you need to stress-test assumptions before committing to a plan, or when you want to expand options before converging on one.',
    triggers: ['refine this idea', 'refine my idea', 'ideate', 'stress-test my plan', 'stress test my plan', 'sharpen the idea', 'idea one-pager', 'refine idea'],
    instructions: `# AddyOsmani Idea Refine
1. Shape a vague idea through divergent then convergent thinking and end with a concrete one-pager — only save it after the user confirms.
2. Full verbatim text: server/agent/skills/addyosmani/idea-refine/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'spec-driven-development',
    category: 'addyosmani',
    description: 'Creates specs before coding. Use when starting a new project, feature, or significant change and no specification exists yet. Gated Specify → Plan → Tasks → Implement, with human review at each gate.',
    triggers: ['spec-driven development', 'write a spec', 'specification before coding', 'spec first', 'requirements document', 'capability map', 'specify before coding', 'prd'],
    instructions: `# AddyOsmani Spec-Driven Development
1. Write the spec first and get human review at each gate (Specify → Plan → Tasks → Implement); no code before the spec is approved.
2. Full verbatim text: server/agent/skills/addyosmani/spec-driven-development/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'planning-and-task-breakdown',
    category: 'addyosmani',
    description: 'Breaks work into ordered tasks. Use when you have a spec or clear requirements and need to break work into implementable tasks. Use when a task feels too large to start, when you need to estimate scope, or when parallel work is possible.',
    triggers: ['task breakdown', 'break into tasks', 'break down the work', 'implementation plan', 'task list', 'estimate scope', 'dependency graph', 'parallelize work', 'break the work into tasks'],
    instructions: `# AddyOsmani Planning and Task Breakdown
1. Decompose a spec into small, ordered, verifiable tasks with explicit acceptance criteria; plan first, write no code during planning.
2. Full verbatim text: server/agent/skills/addyosmani/planning-and-task-breakdown/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'incremental-implementation',
    category: 'addyosmani',
    description: 'Delivers changes incrementally in thin, verifiable slices. Use when implementing any feature or change that touches more than one file, or when picking up the next task from a plan. Use when rolling a change out behind a feature flag, when you are about to write a large amount of code at once, or when a task feels too big to land in one step.',
    triggers: ['incremental implementation', 'incrementally', 'thin slice', 'thin slices', 'vertical slice', 'vertical slices', 'small increments', 'small slices', 'implement in slices', 'feature flag rollout', 'implement incrementally', 'one slice at a time'],
    instructions: `# AddyOsmani Incremental Implementation
1. Build in thin vertical slices — implement one piece, test it, verify it, then expand; never write a whole feature in one pass.
2. Full verbatim text: server/agent/skills/addyosmani/incremental-implementation/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'constraint-driven-development',
    category: 'addyosmani',
    description: 'Establishes a project quality bar as a written contract and stops agents quietly lowering it. Interviews the user on which dimensions matter, records the bar in CONSTRAINTS.md, and watches the diff for a weakened bar.',
    triggers: ['set up constraints', 'define our standards', 'quality bar', 'quality gate', 'CONSTRAINTS.md', 'stop shipping junk', 'constraint-driven development'],
    instructions: `# AddyOsmani Constraint-Driven Development
1. Decide what "good enough to ship" means up front, write it down with numbers in CONSTRAINTS.md, and never weaken it to make a change pass.
2. Full verbatim text: server/agent/skills/addyosmani/constraint-driven-development/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'shipping-and-launch',
    category: 'addyosmani',
    description: 'Prepares production launches. Use when preparing to deploy to production, or when asking what needs to be in place before shipping. Use when you need a pre-launch checklist, when setting up monitoring, when planning a staged rollout, or when you need a rollback strategy.',
    triggers: ['ship to production', 'pre-launch checklist', 'launch checklist', 'go live', 'deploy to production', 'rollback plan', 'staged rollout', 'launch readiness', 'shipping and launch'],
    instructions: `# AddyOsmani Shipping and Launch
1. Ship safely: pre-launch checklist, monitoring in place, rollback ready, staged rollout — every launch reversible, observable, and incremental.
2. Full verbatim text: server/agent/skills/addyosmani/shipping-and-launch/SKILL.md — read it with view_file before following this skill.`
  },
  // --- Agent-first token discipline skill (github.com/nagisanzenin/nonhuman) ---
  {
    name: 'nonhuman',
    category: 'nonhuman',
    description: 'Agent-first token-discipline coding mode: fewest tool calls and output tokens without sacrificing correctness or security.',
    triggers: ['nonhuman', 'token discipline', 'minimal diff', 'fewer calls'],
    instructions: `# Nonhuman Agent Discipline
1. Batch independent searches/reads/edits, keep diffs minimal and complete, and never cut validation, auth, or escaping to save tokens.
2. Full verbatim text: server/agent/skills/nonhuman/SKILL.md — read it with view_file before following this skill.`
  },
  // --- Clean shadcn-admin React + Tailwind + Firebase dashboard starter ---
  {
    name: 'shadcn-admin-dashboard',
    category: 'design',
    description: 'Clean React 19 + TypeScript + Tailwind v4 + Firebase modular Admin Dashboard starter (Overview, Analytics, Tables, Settings, Auth). Zero mock data, zero Clerk.',
    triggers: ['admin panel', 'admin dashboard', 'analytics dashboard', 'saas admin', 'shadcn admin', 'shadcn-admin'],
    instructions: `# Shadcn-Admin Clean Dashboard Starter
1. Template files live at server/agent/templates/shadcn-admin/ (overview, analytics, tables, settings, auth + firebase.ts). Zero mock data, zero Clerk.
2. Full verbatim text: server/agent/skills/shadcn-admin/SKILL.md — read it with view_file before following this skill.`
  },
  // ---- Official Gemini skills (google-gemini/gemini-skills, Apache-2.0) ----
  // Verbatim SKILL.md text lives under server/agent/skills/gemini/<name>/
  // (attribution + license: server/agent/skills/gemini/README.md + LICENSE).
  // Registry instructions below are condensed summaries in the existing
  // registry style; read_skill inlines the full verbatim text. For API
  // details newer than the vendored text, search the gemini-docs MCP
  // server (mcp_gemini_docs_gemini_search_docs) before coding.
  {
    name: 'gemini-api-dev',
    category: 'gemini',
    description: 'Official Google skill: writing code that calls the Gemini API — text generation, multi-turn chat, multimodal understanding, image/video generation, audio transcription, TTS, streaming, Deep Research, function calling, structured output, and migrating from the old generateContent API. SDK usage and best practices for Gemini models and agents in Python and TypeScript.',
    triggers: ['gemini api', 'gemini-api-dev', '@google/genai', 'google-genai', 'generatecontent', 'gemini sdk', 'gemini function calling', 'gemini structured output', 'gemini chatbot', 'জেমিনি এপিআই'],
    instructions: `# Gemini API Development Skill (official, google-gemini/gemini-skills)
1. Use this for any code that calls the Gemini API (Python google-genai or TypeScript @google/genai): text/chat, multimodal, image/video/audio, streaming, function calling, structured output, Deep Research, or migrating off generateContent.
2. Model names and parameters change fast — do not trust memory. The full verbatim skill text (inlined by read_skill) carries the current rules; for anything it does not settle, search the official docs first with mcp_gemini_docs_gemini_search_docs, then mcp_gemini_docs_gemini_get_doc.
3. API keys stay server-side only (env var / key pool), never in browser code, never printed.
4. Full verbatim text: server/agent/skills/gemini/gemini-api-dev/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'gemini-live-api-dev',
    category: 'gemini',
    description: 'Official Google skill: building real-time bidirectional streaming apps with the Gemini Live API — WebSocket audio/video/text streaming, voices, voice activity detection, session management, ephemeral tokens, live transcription/translation, and migrating legacy Live models. SDKs: google-genai (Python), @google/genai (JavaScript/TypeScript).',
    triggers: ['gemini live api', 'gemini-live-api-dev', 'live api', 'realtime voice', 'real-time voice', 'voice agent', 'live transcription', 'live translation', 'লাইভ কল', 'ভয়েস কল'],
    instructions: `# Gemini Live API Development Skill (official, google-gemini/gemini-skills)
1. Use this for real-time bidirectional voice/video/text streaming with the Gemini Live API, and for migrating legacy Live models to current ones.
2. Session setup, voices, VAD and token handling are version-sensitive — follow the full verbatim skill text (inlined by read_skill), and search mcp_gemini_docs_gemini_search_docs for anything it does not settle.
3. Ephemeral tokens / API keys stay server-side; the browser never holds a raw Gemini key.
4. Full verbatim text: server/agent/skills/gemini/gemini-live-api-dev/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'gemini-api-cli',
    category: 'gemini',
    description: 'Official Google skill: calling the Gemini API from the shell with the gemini-api CLI — media generation (images, TTS, music, video), file and YouTube analysis, audio/video transcription, Deep Research, and sandboxed agents.',
    triggers: ['gemini-api cli', 'gemini-api-cli', 'gemini cli', 'gemini shell', 'gemini command line'],
    instructions: `# Gemini API CLI Skill (official, google-gemini/gemini-skills)
1. Use this when the task is shell-side Gemini work (media generation, file/YouTube analysis, transcription, Deep Research, sandboxed agents) rather than application code — for app code use gemini-api-dev / gemini-live-api-dev instead.
2. Do NOT run upstream install scripts (curl|sh) from the skill text inside this app; if the CLI is not already available, say so and use this app's own tools / the gemini-docs MCP search instead.
3. Full verbatim text: server/agent/skills/gemini/gemini-api-cli/SKILL.md — read it with view_file before following this skill.`
  },
  {
    name: 'gemini-omni-flash-api',
    category: 'gemini',
    description: 'Official Google skill: generative video editing, text-to-video, image- and video-referenced video generation, first-frame and first-and-last-frame transitions, and video extensions using Gemini Omni Flash via the official google-genai SDK, including ffmpeg pre-processing workflows.',
    triggers: ['gemini omni', 'gemini-omni-flash-api', 'omni flash', 'text to video', 'text-to-video', 'video generation', 'video editing ai', 'ভিডিও বানাও'],
    instructions: `# Gemini Omni Flash API Skill (official, google-gemini/gemini-skills)
1. Use this for Omni Flash video work: text-to-video, image/video-referenced generation, frame transitions, extensions, and generative video editing via the google-genai SDK.
2. Upstream helper scripts referenced by the skill text are NOT vendored in this repo — do not invent them; implement with this app's tools, and check current model/parameter details with mcp_gemini_docs_gemini_search_docs.
3. Regional restrictions and availability in the verbatim text apply — surface them honestly instead of promising output.
4. Full verbatim text: server/agent/skills/gemini/gemini-omni-flash-api/SKILL.md — read it with view_file before following this skill.`
  },
];

// A20 (M57): dedupe each skill's triggers array at load — several
// generated entries repeat their first trigger, which double-scored
// them in matchSkillsForPrompt (+4 instead of +2). The registry is the
// single place this is fixed, so every caller benefits.
// Pass1 A21-H3: generic/stopword single-word triggers derived from
// description prose ('agent' on 63 skills, 'expert' on 37…) caused
// systematic false preloads. They are pruned at load; multi-word
// triggers and exact names still match. Bengali triggers are added
// for the core build skills (Bengali-first user).
const GENERIC_TRIGGERS = new Set([
  'agent', 'expert', 'specialist', 'design', 'building', 'comprehensive',
  'patterns', 'with', 'reduce', 'common', 'including', 'creating', 'create',
  'build', 'using', 'use', 'used', 'support', 'system', 'systems', 'tool',
  'tools', 'development', 'developer', 'application', 'applications',
  'management', 'advanced', 'modern', 'professional', 'quality', 'best',
  'practices', 'guide', 'complete', 'full', 'new', 'help', 'work', 'research',
  'writing', 'content', 'page', 'website', 'site', 'app', 'email',
  'make', 'makes', 'making', 'democratizes', 'get', 'set', 'add', 'way', 'thing',
]);
const BENGALI_CORE_TRIGGERS: Record<string, string[]> = {
  'frontend-design': ['ওয়েবসাইট', 'ল্যান্ডিং পেজ', 'ডিজাইন', 'হোমপেজ', 'পোর্টফোলিও', 'landing page', 'homepage', 'website', 'portfolio website'],
  'frontend-developer': ['ওয়েবসাইট বানাও', 'সাইট বানাও', 'সাইট', 'ওয়েব অ্যাপ', 'রিঅ্যাক্ট', 'react app'],
  'bd-shop-frontend': ['দোকান', 'শপ', 'ই-কমার্স', 'পণ্য', 'অর্ডার', 'my shop', 'shop website', 'online shop'],
  'motion-brew-components': ['অ্যানিমেশন', 'এনিমেশন', 'মোশন', 'animation', 'animated'],
  'applet-seo': ['এসইও', 'গুগলে আসবে'],
  'image-generation': ['ছবি বানাও', 'ছবি তৈরি', 'ব্যানার', 'image generation', 'generate image'],
  'bd-business-frontend': ['বুকিং', 'সেলুন', 'ব্যবসা', 'booking'],
  // Pass3-merge R5: build-intent phrases — bare ব্লগ/blog stay weak on
  // chat (BARE_NOUN_CORE_TRIGGERS), but "আমার ব্লগ বানাও" is a build
  // request and must preload the blog skill.
  'bd-blog-frontend': ['ব্লগ', 'blog', 'ব্লগ বানাও', 'ব্লগ ওয়েবসাইট', 'blog website', 'build a blog'],
  'bd-media-frontend': ['গ্যালারি', 'gallery', 'ছবির গ্যালারি', 'গ্যালারি বানাও', 'photo gallery', 'gallery website'],
  // C21-M3: Bengali + plain-English domain vocabulary for the top
  // build intents (only 9/670 skills had any Bengali trigger).
  'auth-integration-engineer': ['লগইন', 'লগইন সিস্টেম', 'সাইন ইন', 'login page', 'login system'],
  'database-design': ['ডাটাবেস', 'ডেটাবেস'],
  'payment-integration': ['পেমেন্ট', 'বিকাশ', 'bkash', 'নগদ পেমেন্ট'],
  'deployment-engineer': ['ডিপ্লয়', 'deploy my app', 'deploy to railway', 'deploy this'],
  'systematic-debugging': ['বাগ ফিক্স', 'কোড ঠিক', 'ডিবাগ', 'fix the bug'],
  'testing': ['টেস্ট লিখো', 'টেস্ট লেখো'],
  'shadcn-admin-dashboard': ['অ্যাডমিন প্যানেল', 'admin panel'],
  'agent-messaging': ['হোয়াটসঅ্যাপ বট', 'whatsapp bot', 'chatbot for whatsapp', 'চ্যাটবট'],
  'mobile-app-developer': ['মোবাইল অ্যাপ', 'mobile app'],
  'python-pro': ['python script', 'পাইথন স্ক্রিপ্ট'],
  'email-sequence': ['email marketing', 'ইমেইল মার্কেটিং'],
};
// C21-M3: bare core nouns over-fire on non-build chat ("আমার দোকানের
// হিসাব", "অর্ডার ট্র্যাক করো") — on chat turns they score weakly.
const BARE_NOUN_CORE_TRIGGERS = new Set(['দোকান', 'শপ', 'পণ্য', 'অর্ডার', 'ব্যবসা', 'ব্লগ', 'blog', 'গ্যালারি', 'gallery']);
for (const skill of CODING_SKILLS_REGISTRY) {
  skill.triggers = [...new Set(skill.triggers.map((t) => t.trim()).filter(Boolean))]
    .filter((t) => t.includes(' ') || t.includes('-') || !GENERIC_TRIGGERS.has(t.toLowerCase()));
  const bn = BENGALI_CORE_TRIGGERS[skill.name];
  if (bn) skill.triggers = [...new Set([...skill.triggers, ...bn])];
}

/** Escape a literal for use inside a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Cached word-boundary RegExps, keyed by lowercased needle —
// matchSkillsForPrompt runs ~10k trigger checks per prompt, so the
// patterns are compiled once, not per call. */
const wordBoundaryRegexCache = new Map<string, RegExp>();

/** A20 (M57/M58): word-boundary matching. The old code used
 * text.includes(trigger), so a 2-char trigger like 'ai' matched
 * 'said' / 'email' / 'again' and 'ui' matched 'build' / 'guide', and
 * a hyphen-split name part like 'design' fired on any prompt
 * containing "design". A trigger / name part now counts only as a
 * whole word (or whole phrase), bounded by non-letter/non-digit
 * characters — Unicode-aware, so Bengali triggers work too. */
export function matchesWordBoundary(text: string, needle: string): boolean {
  const n = (needle || '').toLowerCase().trim();
  if (!n) return false;
  return matchesWordBoundaryLower((text || '').toLowerCase(), n);
}

/** B14-M6: pre-lowercased text + pre-normalized needle — the hot
 * path must not re-lowercase the whole prompt per gated check. */
function matchesWordBoundaryLower(lowerText: string, n: string): boolean {
  // R2-P1-S15-L1: needle and text are both lowercased by the caller
  // (exported wrapper above / matchSkillsForPrompt index below).
  let re = wordBoundaryRegexCache.get(n);
  if (!re) {
    // A trigger ending (or starting) in punctuation — e.g. 'og:' or
    // 'better-' — already ends at a word boundary, so requiring a
    // non-letter/non-digit after (or before) it would make it match
    // only 'og: ' and never 'og:title' / 'better-colors'. Only
    // word-char edges need the boundary check.
    const startsWord = /[\p{L}\p{N}]/u.test(n[0]);
    const endsWord = /[\p{L}\p{N}\p{M}]/u.test(n[n.length - 1]);
    const prefix = startsWord ? `(^|[^\\p{L}\\p{N}\\p{M}])` : '';
    // C21-M1: Bengali definite/plural/case suffixes (টা/গুলো/এর/তে…)
    // attach directly to the noun — allow one after a Bengali needle
    // before the boundary, and treat vowel signs (\p{M}) as
    // word-internal so ের-matching is deliberate, not accidental.
    const bengaliSuffix = /[\u0980-\u09ff]/.test(n)
      ? '(?:গুলো|গুলি|থেকে|টা|টি|দের|এর|তে|ের|য়|ে)?'
      : '';
    const suffix = endsWord ? `${bengaliSuffix}([^\\p{L}\\p{N}\\p{M}]|$)` : '';
    re = new RegExp(`${prefix}${escapeRegExp(n)}${suffix}`, 'u');
    if (wordBoundaryRegexCache.size > 4096) wordBoundaryRegexCache.clear();
    wordBoundaryRegexCache.set(n, re);
  }
  return re.test(lowerText);
}

/** Small Levenshtein distance (insert/delete/substitute = 1) for
 * close-match suggestions. Names are short; the O(n·m) table is fine. */
function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

export function getSkillByName(name: string): SkillDefinition | undefined {
  const normalized = (name || '').trim().toLowerCase();
  // L10: empty name must not match everything — ''.includes('') is true
  // for every skill name, so find() would return the first skill.
  if (!normalized) return undefined;
  // A20 (H25): EXACT match only. The old code also returned the FIRST
  // registry entry whose name merely CONTAINED the query, so
  // read_skill('frontend') silently returned 'frontend-design' instead
  // of 'frontend-developer', and read_skill('test') returned 'testing'
  // ahead of 'test-driven-development'. An inexact name now resolves
  // to nothing — the caller lists close matches (suggestSkills) instead
  // of following the wrong skill's instructions.
  return CODING_SKILLS_REGISTRY.find((s) => s.name.toLowerCase() === normalized);
}

/** Close matches for a name with no exact hit: exact-prefix matches
 * first, then edit-distance candidates (distance ≤ 3), best first.
 * The read_skill executor returns these in its error so the model can
 * retry with the right name instead of silently getting the wrong skill. */
export function suggestSkills(name: string, limit = 5): string[] {
  const normalized = (name || '').trim().toLowerCase();
  if (!normalized) return [];
  const scored: Array<{ name: string; rank: number; dist: number }> = [];
  for (const s of CODING_SKILLS_REGISTRY) {
    const lower = s.name.toLowerCase();
    if (lower === normalized) continue;
    if (lower.startsWith(normalized)) {
      scored.push({ name: s.name, rank: 0, dist: lower.length - normalized.length });
    } else {
      const dist = editDistance(normalized, lower);
      if (dist <= 3) scored.push({ name: s.name, rank: 1, dist });
    }
  }
  scored.sort((a, b) => a.rank - b.rank || a.dist - b.dist || a.name.localeCompare(b.name));
  return scored.slice(0, Math.max(0, limit)).map((s) => s.name);
}

export function listAllSkillsSummary(): Array<{ name: string; category: string; description: string; triggers: string[] }> {
  return CODING_SKILLS_REGISTRY.map(({ name, category, description, triggers }) => ({
    name,
    category,
    description,
    // Copy: callers must not be able to mutate the registry's own
    // triggers array (push/sort) through a returned summary.
    triggers: [...triggers]
  }));
}

/**
 * Match skills against a user request using each skill's `triggers` field.
 * A20 (M57/M58): triggers and hyphen-split name parts match on WORD
 * BOUNDARIES only (matchesWordBoundary) — the old substring matching
 * let 2-char triggers ('ai', 'ui') fire on almost any English prompt
 * and let a name part ('design') fire on any prompt containing it.
 * Triggers are deduped at load (see above), so a repeated trigger can
 * no longer double-score a skill. Returns up to `maxSkills` skills,
 * best match first. The full instruction text of every skill is kept
 * intact in the registry — this only selects.
 */
/** Build/fix-only engineering skills: never auto-loaded on plain chat turns. */
export const BUILD_FIX_ONLY_SKILLS = new Set<string>([
  'pocock-tdd',
  'pocock-diagnosing-bugs',
  'pocock-implement-spec',
  'incremental-implementation',
  'constraint-driven-development',
  'shipping-and-launch',
]);

/** R2-P1-S15-L4: hyphen-split name parts that are bare everyday words
 * and therefore not a match signal on their own (see the loop in
 * matchSkillsForPrompt). Kept to exactly the words whose bare
 * single-word triggers this slice drops, so no other skill's
 * name-part matching changes. */
const GENERIC_NAME_PARTS = new Set(['clean', 'actions', 'motion', 'generation', 'templates', 'template', 'editing', 'portfolio', 'dashboard', 'inventory', 'research', 'spec', 'constraint', 'agent', 'design', 'expert', 'developer', 'development', 'management', 'system', 'tool', 'tools', 'pro', 'app', 'web', 'code', 'data', 'test', 'testing', 'build', 'builder', 'general', 'advanced', 'modern', 'manager', 'senior', 'engineer', 'make', 'ship', 'audit', 'review', 'security', 'performance', 'architecture', 'optimize', 'python', 'railway', 'write']);

// Pass2 B21-M1: a single-word trigger shared by many skills is not a
// signal ('optimize' x23, 'architecture' x18, 'railway' x13...).
// Frequency is computed once at load; common single words score
// weakly and never count as "strong" on their own.
const TRIGGER_FREQUENCY = new Map<string, number>();
for (const skill of CODING_SKILLS_REGISTRY) {
  for (const t of new Set(skill.triggers.map((x) => x.toLowerCase().trim()))) {
    TRIGGER_FREQUENCY.set(t, (TRIGGER_FREQUENCY.get(t) ?? 0) + 1);
  }
}
const COMMON_TRIGGER_FREQ = 3; // C21-M2: >=4 skills sharing a single word = weak

/** B14-M6: normalized match index, built once at load — lowercased
 * triggers with first word + word count + strong/core flags, and
 * lowercased name + parts. Per turn this replaces ~10k
 * toLowerCase/trim/split normalizations. */
interface SkillMatchIndexEntry {
  skill: SkillDefinition;
  nameLower: string;
  nameParts: string[];
  triggers: Array<{ t: string; firstWord: string; words: number; strong: boolean; core: boolean }>;
}
let skillMatchIndex: SkillMatchIndexEntry[] | null = null;
function getSkillMatchIndex(): SkillMatchIndexEntry[] {
  if (skillMatchIndex) return skillMatchIndex;
  skillMatchIndex = CODING_SKILLS_REGISTRY.map((skill) => {
    const nameLower = skill.name.toLowerCase();
    const nameParts = nameLower.split('-');
    return {
      skill,
      nameLower,
      nameParts,
      triggers: skill.triggers
        .map((trigger) => {
          const t = trigger.toLowerCase().trim();
          const words = t ? t.split(/\s+/).length : 0;
          return {
            t,
            firstWord: t.split(/\s+/)[0] ?? '',
            words,
            strong: words > 1 || t.length >= 8 || nameParts.includes(t) || BUILD_FIX_ONLY_SKILLS.has(skill.name),
            core: BENGALI_CORE_TRIGGERS[skill.name]?.includes(t) ?? false,
          };
        })
        .filter((x) => x.t),
    };
  });
  return skillMatchIndex;
}

export function matchSkillsForPrompt(
  prompt: string,
  maxSkills: number = 3,
  options?: { isBuildOrFix?: boolean },
): SkillDefinition[] {
  const text = (prompt || '').toLowerCase();
  if (!text.trim() || maxSkills <= 0) return [];
  const allowBuildFixSkills = options?.isBuildOrFix === true;
  const scored = getSkillMatchIndex().map(({ skill, nameLower: name, nameParts, triggers }) => {
    if (BUILD_FIX_ONLY_SKILLS.has(skill.name) && !allowBuildFixSkills) {
      return { skill, score: 0 };
    }
    let score = 0;
    let strong = false;
    let phraseOrCore = false;
    for (const { t, firstWord, words, strong: triggerStrong, core } of triggers) {
      if (text.includes(firstWord) && matchesWordBoundaryLower(text, t)) {
        // R2-P3-S15-M1: score match specificity, not just presence.
        // A multi-word trigger matching the exact phrase ('ship to
        // production', 'quality bar', 'integration branch') is a far
        // stronger signal than a single generic word of that phrase
        // ('production', 'quality', 'integration') — yet both earned
        // +2, and generic skills then added +1 for the same word as
        // a name part, crowding the phrase's own skill out of the
        // top-3 preload (9 of 47 gated trigger phrases). Each extra
        // word in the matched trigger adds +2, so an exact phrase
        // outscores any single-word trigger + name-part combination.
        const bareNounChat = core && !allowBuildFixSkills && BARE_NOUN_CORE_TRIGGERS.has(t);
        const commonSingle = (words === 1 && (TRIGGER_FREQUENCY.get(t) ?? 0) > COMMON_TRIGGER_FREQ
          && !core) || bareNounChat;
        if (commonSingle) {
          score += 1;
          continue;
        }
        if (triggerStrong) { strong = true; score += 1; }
        if (words > 1 || core || BUILD_FIX_ONLY_SKILLS.has(skill.name)) phraseOrCore = true;
        // Core build skills' curated triggers outrank vendored duplicates.
        if (core) score += 4;
        score += (t.length >= 6 ? 2 : 1) + 2 * (words - 1);
      }
    }
    if (text.includes(name) && matchesWordBoundaryLower(text, name)) {
      // A skill whose whole name is an everyday word ('templates')
      // is not a strong signal on that word alone.
      if (GENERIC_NAME_PARTS.has(name)) score += 1;
      else { score += 3; strong = true; phraseOrCore = true; }
    }
    for (const part of nameParts) {
      // R2-P1-S15-L4 (second half): dropping the bare-word triggers
      // alone does not stop the over-fire — the hyphen-split name
      // parts score the same words ('research' in pocock-research,
      // 'spec' in spec-driven-development, 'constraint' in
      // constraint-driven-development). These parts are everyday
      // English, not a signal: 'research the best chart library' or
      // 'fix the bug per the spec' must not pre-load the procedure.
      // The full skill name above still scores, and the multi-word
      // triggers ('research this', 'write a spec', 'set up
      // constraints') still fire.
      if (part.length >= 4 && !GENERIC_NAME_PARTS.has(part) && text.includes(part) && matchesWordBoundaryLower(text, part)) score += 1;
    }
    return { skill, score, strong, phraseOrCore };
  // C21-M2: a single-word-only match needs the full score>=4 bar;
  // the strong&&score>=2 shortcut is for phrase/core/name matches.
  }).filter(({ score, strong, phraseOrCore }) => score >= 4 || (strong && phraseOrCore && score >= 2));
  scored.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
  return scored.slice(0, maxSkills).map(({ skill }) => skill);
}
