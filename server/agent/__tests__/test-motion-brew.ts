// Motion Brew animated React components (user decision 2026-12-03 00:17):
// the builder uses REAL Motion Brew components for animation in React builds.
// Proof (~/workspace/motion-proof/PROOF.md): a Vite 6 + React 19 + Tailwind v4
// project installed `motion` through the install_applet_package argv, fetched
// blur-text.tsx + magnetic-button.tsx live, typechecked, built clean, passed
// the builder's own checkPreviewPage, and rendered the animation in headless
// Chromium. This test pins the integration: the skill resolves, the fetch
// URLs + dep mapping are correct, a REAL component fetched live parses as
// valid TSX, and the plan-first prompt wires the skill in.
//
// Run: npx tsx server/agent/__tests__/test-motion-brew.ts
// Exit 0 on pass, non-zero on failure.
// Live network: one GET to motion-brew.com + one to raw.githubusercontent.com
// (the real component files). Everything else is offline.

import assert from 'node:assert';

// Fake keys (obviously not real) — env is read at import time by the
// model-chain modules, so set it before the imports below.
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.GEMINI_API_KEY;
process.env.FREE_LLM_API_ROUTING = 'off';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
delete process.env.BROWSER_WORKER_URL;
delete process.env.BROWSER_WORKER_KEY;

const { getSkillByName, matchSkillsForPrompt, listAllSkillsSummary } = await import('../skillsRegistry.ts');
const { getNexusSystemInstruction } = await import('../websiteDeployer.ts');
const {
  MOTION_BREW_MCP_URL,
  motionBrewComponentUrl,
  motionBrewGithubRawUrl,
  isMotionBrewSlug,
  motionBrewDepsForImports,
} = await import('../motionBrew.ts');

let checks = 0;
function check(cond: unknown, msg: string) {
  checks++;
  assert.ok(cond, msg);
}

// --- 1. The skill resolves in the registry -------------------------------
const skill = getSkillByName('motion-brew-components');
check(skill !== undefined, 'motion-brew-components must resolve via getSkillByName');
check(skill?.category === 'design', 'skill category must be design');
check(
  typeof skill?.instructions === 'string' && skill.instructions.includes('Tailwind CSS v4'),
  'skill must state the Tailwind v4 requirement',
);
check(
  typeof skill?.instructions === 'string' && skill.instructions.includes('install_applet_package'),
  'skill must tell the model to install deps with install_applet_package before importing',
);
check(
  typeof skill?.instructions === 'string' && skill.instructions.includes('projects/<session>/'),
  'skill must place component files under projects/<session>/',
);
check(
  typeof skill?.instructions === 'string' && skill.instructions.includes('never invent'),
  'skill must forbid inventing component slugs',
);
check(
  listAllSkillsSummary().some((s) => s.name === 'motion-brew-components'),
  'skill must appear in the registry summary (read_skill list)',
);

// --- 2. Trigger matching: animation asks match, plain builds do not ------
const animated = matchSkillsForPrompt('add animated buttons and cards to my shop');
check(
  animated.some((s) => s.name === 'motion-brew-components'),
  'an animated-buttons prompt must match motion-brew-components',
);
const plain = matchSkillsForPrompt('build a simple landing page with a hero and contact section');
check(
  !plain.some((s) => s.name === 'motion-brew-components'),
  'a plain landing-page prompt must NOT match motion-brew-components',
);

// --- 3. Fetch URLs + slug validation --------------------------------------
check(
  motionBrewComponentUrl('blur-text') === 'https://motion-brew.com/r/blur-text.tsx',
  'component download URL must be motion-brew.com/r/<slug>.tsx',
);
check(
  motionBrewGithubRawUrl('blur-text') ===
    'https://raw.githubusercontent.com/easiblu/motion-brew-components/main/components/blur-text.tsx',
  'GitHub raw fallback URL must be components/<slug>.tsx on main',
);
check(MOTION_BREW_MCP_URL.startsWith('https://motion-brew.com/mcp'), 'MCP endpoint must be motion-brew.com/mcp');
check(isMotionBrewSlug('blur-text'), 'blur-text is a valid slug');
check(isMotionBrewSlug('magnetic-button'), 'magnetic-button is a valid slug');
check(!isMotionBrewSlug('Blur Text'), 'slugs with spaces/capitals are invalid');
check(!isMotionBrewSlug('../evil'), 'path-traversal slugs are invalid');
check(!isMotionBrewSlug(''), 'empty slug is invalid');

// --- 4. Dep mapping from import lines (offline unit cases) ---------------
check(
  JSON.stringify(motionBrewDepsForImports(
    'import { motion } from "motion/react";\nimport { clsx } from "clsx";\nimport { twMerge } from "tailwind-merge";\nimport React from "react";\n',
  )) === JSON.stringify(['clsx', 'motion', 'tailwind-merge']),
  'motion/clsx/tailwind-merge imports must map to those three packages (react ignored)',
);
check(
  motionBrewDepsForImports('import { gsap } from "gsap";\n').includes('gsap'),
  'a gsap import must add gsap',
);
check(
  motionBrewDepsForImports('import * as THREE from "three";\n').includes('three'),
  'a three import must add three',
);
check(
  JSON.stringify(motionBrewDepsForImports('import { cn } from "./utils";\nimport React from "react";\n')) ===
    JSON.stringify([]),
  'relative + react imports must map to no packages',
);
// L9 (audit slice 20): side-effect imports have no `from` clause — the old
// regex missed them entirely, so a component using one lost its dependency.
check(
  motionBrewDepsForImports("import 'motion/react';\n").includes('motion'),
  "a side-effect import ('motion/react') must add motion",
);
// R2-P3-S20-L10: type-only imports are erased at compile time —
// counting them caused phantom installs. (This pin previously
// asserted the opposite; the Pass 3 finding reverses it.)
check(
  !motionBrewDepsForImports("import type { MotionProps } from 'motion/react';\n").includes('motion'),
  'an `import type … from` must NOT add motion (erased at compile time)',
);

// --- 5. LIVE: fetch a REAL component, parse it, identify its deps --------
// Live fetches with a per-attempt 15 s abort, retried on transient
// failure: under a loaded machine (e.g. the full suite running in
// parallel on 1.5 shared CPUs) a single fetch can stall past 15 s and
// abort even though the host answers in ~3 s unloaded — the bare
// `fetch(url, { signal: AbortSignal.timeout(15000) })` crashed the
// whole test with an uncaught TimeoutError. Retrying does not weaken
// any assertion below: the same status/content/identity checks still
// apply to the fetched bytes; only transient slowness is tolerated.
async function fetchLive(url: string, label: string): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      return res;
    } catch (e) {
      lastError = e;
      console.log(`live fetch ${label} attempt ${attempt}/3 failed (${e instanceof Error ? e.name : String(e)}) — retrying`);
    }
  }
  throw new Error(`live fetch of ${label} failed after 3 attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}
const liveRes = await fetchLive(motionBrewComponentUrl('blur-text'), 'motion-brew.com/r/blur-text.tsx');
check(liveRes.status === 200, `live fetch of blur-text.tsx must be 200 (got ${String(liveRes.status)})`);
const liveText = await liveRes.text();
check(liveText.includes('BlurText'), 'live blur-text.tsx must contain the BlurText component');
check(liveText.includes('motion/react'), 'live blur-text.tsx must import motion/react');
check(liveText.length > 1000, 'live blur-text.tsx must be a real file, not an error page');
const esbuild = await import('esbuild');
const parsed = await esbuild.transform(liveText, { loader: 'tsx' });
check(parsed.code.length > 1000, 'live blur-text.tsx must parse as valid TSX');
check(
  JSON.stringify(motionBrewDepsForImports(liveText)) === JSON.stringify(['clsx', 'motion', 'tailwind-merge']),
  'live blur-text.tsx imports must map to exactly clsx + motion + tailwind-merge',
);
// GitHub raw fallback serves the identical file.
const rawRes = await fetchLive(motionBrewGithubRawUrl('blur-text'), 'raw.githubusercontent.com blur-text.tsx');
check(rawRes.status === 200, `GitHub raw fallback must be 200 (got ${String(rawRes.status)})`);
const rawText = await rawRes.text();
check(rawText === liveText, 'GitHub raw fallback must serve the identical blur-text.tsx bytes');

// --- 6. Plan-first prompt wires the skill in ------------------------------
const instruction = getNexusSystemInstruction('general');
check(
  instruction.includes("read_skill('motion-brew-components')"),
  'plan-first instruction must require read_skill(motion-brew-components) for animated React builds',
);
check(
  instruction.includes('never hand-write an animated approximation'),
  'plan-first instruction must forbid hand-written animation approximations',
);

console.log(`test-motion-brew: ${String(checks)} checks passed`);
