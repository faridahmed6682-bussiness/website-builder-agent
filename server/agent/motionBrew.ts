// Motion Brew animated React components — fetch + dependency helpers.
//
// Motion Brew (https://motion-brew.com) is a free library of 100 animated
// React components (MIT, no key, no account): each one a single .tsx file,
// styled with Tailwind CSS v4 classes, animated with Motion (motion/react)
// or GSAP. Verified live 2026-12-03 (see ~/workspace/motion-proof/PROOF.md):
// a builder-style Vite 6 + React 19 + Tailwind v4 project installs `motion`
// through the install_applet_package argv, fetches blur-text.tsx +
// magnetic-button.tsx verbatim, typechecks, builds clean, passes the
// builder's own checkPreviewPage, and renders the animation in headless
// Chromium. React/TSX builds ONLY — single-file HTML builds (Tailwind Play
// CDN) cannot use these components.
//
// Fetch paths (no MCP client in this codebase, so the model fetches files
// directly — both URLs are public hosts, so the SSRF check passes them):
//   primary:  https://motion-brew.com/r/<slug>.tsx
//   fallback: https://raw.githubusercontent.com/easiblu/motion-brew-components/main/components/<slug>.tsx
// Discovery: the free MCP server at https://motion-brew.com/mcp
// (search_components / list_components / get_component / get_install_plan /
// get_setup) documents the catalogue; the skill text carries the category
// table so the model can pick a slug without a live lookup.

export const MOTION_BREW_SITE_URL = 'https://motion-brew.com';
export const MOTION_BREW_MCP_URL = 'https://motion-brew.com/mcp';
export const MOTION_BREW_REPO_URL = 'https://github.com/easiblu/motion-brew-components';

/** Direct download URL for one component file, e.g. `blur-text` -> .../r/blur-text.tsx */
export function motionBrewComponentUrl(slug: string): string {
  return `${MOTION_BREW_SITE_URL}/r/${slug}.tsx`;
}

/** GitHub raw fallback for the same file (repo layout is flat: components/<slug>.tsx). */
export function motionBrewGithubRawUrl(slug: string): string {
  return `https://raw.githubusercontent.com/easiblu/motion-brew-components/main/components/${slug}.tsx`;
}

/** A Motion Brew slug is lowercase kebab-case, e.g. `blur-text`, `magnetic-button`. */
export function isMotionBrewSlug(slug: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug || '');
}

/**
 * npm packages a Motion Brew component file needs, read from its own import
 * lines. Every component imports `motion/react` and (almost always) `clsx`
 * + `tailwind-merge`; some also import `gsap` or `three`. React itself is
 * the project's own dependency and is never listed here. Relative imports
 * are the file's own helpers (the `cn()` helper ships inside the file).
 * Sorted, de-duplicated. The caller installs the result with
 * install_applet_package BEFORE writing the component file.
 */
export function motionBrewDepsForImports(code: string): string[] {
  const found = new Set<string>();
  // L9 (audit slice 20): the old regex required a `from` clause, so a
  // side-effect import (`import 'motion/react';`) never matched and its
  // dependency was missed. The `from …` group is now optional.
  const importRe = /^\s*import\s+(?:[^'"]*from\s*)?['"]([^'"]+)['"]/gm;
  for (const m of (code || '').matchAll(importRe)) {
    const spec = m[1];
    if (!spec || spec.startsWith('.') || spec.startsWith('/')) continue;
    if (spec === 'motion' || spec.startsWith('motion/')) found.add('motion');
    else if (spec === 'gsap' || spec.startsWith('gsap/')) found.add('gsap');
    else if (spec === 'three' || spec.startsWith('three/')) found.add('three');
    else if (spec === '@react-three/fiber' || spec.startsWith('@react-three/fiber/')) found.add('@react-three/fiber');
    else if (spec === 'clsx') found.add('clsx');
    else if (spec === 'tailwind-merge') found.add('tailwind-merge');
    // react / react-dom are the project's own deps — never listed.
  }
  return [...found].sort();
}
