// DEAD / REFERENCE-ONLY (A30-M1): no production call site imports
// this module. The live Motion Brew path is prompt text in
// skillsRegistry.ts (the model fetches component URLs itself).
// Kept only because tests pin its helpers; do not wire it in
// without re-reading this banner.
//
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

/** R2-P2-S20-L14: validate the slug inside the builders — an unchecked
 * `../` segment used to pass straight into the URL if a future caller
 * handed model input to these helpers. */
function requireMotionBrewSlug(slug: string): string {
  if (!isMotionBrewSlug(slug)) throw new Error(`Invalid Motion Brew slug: ${String(slug)}`);
  return slug;
}

/** Direct download URL for one component file, e.g. `blur-text` -> .../r/blur-text.tsx */
export function motionBrewComponentUrl(slug: string): string {
  return `${MOTION_BREW_SITE_URL}/r/${requireMotionBrewSlug(slug)}.tsx`;
}

/** GitHub raw fallback for the same file (repo layout is flat: components/<slug>.tsx). */
export function motionBrewGithubRawUrl(slug: string): string {
  return `https://raw.githubusercontent.com/easiblu/motion-brew-components/main/components/${requireMotionBrewSlug(slug)}.tsx`;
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
  // Strip comments first so a commented-out import is not counted
  // (R2-P2-S20-L14). Block comments, then whole-line // comments.
  const stripped = (code || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  // L9 (audit slice 20): side-effect imports (`import 'motion/react';`)
  // count. R2-P2-S20-L14: re-exports (`export { x } from 'gsap'`),
  // dynamic imports (`await import('three')`) and `require('clsx')`
  // count too — the old line-anchored import-only scan missed all
  // three, so their packages were never installed.
  // R2-P3-S20-L10: capture the import/export clause so type-only
  // forms (`import type {…} from`, `export type … from`,
  // `import { type X } from`) can be excluded — they are erased at
  // compile time and installing them is a phantom install.
  const specRe =
    /(?:^\s*(import|export)\s+([^'"]*?)\bfrom\s*|^\s*import\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/gm;
  for (const m of stripped.matchAll(specRe)) {
    const clause = (m[2] || '').trim();
    const spec = m[3];
    if (clause) {
      if (/^type(?:\s|\{|$)/.test(clause)) continue;
      // `import { type A, type B } from 'pkg'` — every binding is
      // type-only, so the whole import is erased too.
      const braced = /^\{([^}]*)\}$/.exec(clause);
      if (braced && braced[1].split(',').every((part) => /^\s*type\s+\S/.test(part))) continue;
    }
    // R2-P3-S20-L10: URL/CDN specifiers (`https://esm.sh/gsap`),
    // virtual modules (`virtual:icons`) and path aliases (`~/lib`,
    // `$lib/x`, `#imports`) are not npm packages — the old scan
    // handed `https:` / `~` / `$lib` to the installer.
    if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@/')) continue;
    if (spec.includes(':') || spec.startsWith('~') || spec.startsWith('$') || spec.startsWith('#')) continue;
    // Map any specifier to its package: subpaths collapse to the
    // package (`clsx/dist/...` -> clsx, `motion/react` -> motion) and
    // scoped packages keep both segments (`@gsap/react`,
    // `@react-three/fiber/...` -> @react-three/fiber). A bare scope
    // (`@scope` with no package segment) is not a package.
    if (spec.startsWith('@') && !/^@[^/]+\/[^/]+/.test(spec)) continue;
    const pkg = spec.startsWith('@')
      ? spec.split('/').slice(0, 2).join('/')
      : spec.split('/')[0];
    if (!pkg || pkg === 'react' || pkg === 'react-dom') continue;
    found.add(pkg);
  }
  return [...found].sort();
}
