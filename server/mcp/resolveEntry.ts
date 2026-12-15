// Resolve a def's entry point to an absolute file path inside
// node_modules. Uses createRequire (works both under tsx in dev and
// in the esbuild bundle, where --packages=external keeps node_modules
// external and require.resolve walks up from the bundle). Three
// shapes, tried in order:
//   1. require.resolve('<pkg>/<entry>') — works when the package has
//      no "exports" map (server-github, server-sequential-thinking,
//      context7-mcp).
//   2. Walk up from require.resolve('<pkg>') (the main file) until a
//      directory holding package.json is found, then join the entry
//      — needed when the package DOES have an "exports" map that
//      blocks the subpath (@supabase/mcp-server-supabase: neither
//      './dist/cli.js' NOR './package.json' is exported; but its main
//      dist/index.cjs resolves, and the package root is two levels
//      up). The main file's own dir is NOT the package root.
//   3. <cwd>/node_modules/<pkg>/<entry> as a last resort.
// Returns null when the entry cannot be resolved — the caller marks
// the server failed with an honest error, never throws, never spawns
// anything else. No user input reaches this function: packageName and
// entry come only from allow-listed def modules.
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { McpServerDef } from './types.ts';

const requireFromHere = createRequire(import.meta.url);

/** Absolute path of the server entry file, or null when it cannot be
 * resolved from the installed node_modules. */
export function resolveServerEntry(def: McpServerDef): string | null {
  // HTTP defs (gemini-docs) have no local entry point — nothing to
  // resolve, nothing to spawn.
  if (def.transport !== 'stdio') return null;
  const subpath = `${def.packageName}/${def.entry}`;
  try {
    const resolved = requireFromHere.resolve(subpath);
    if (existsSync(resolved)) return resolved;
  } catch {
    // Exports map blocks the subpath — fall through.
  }
  try {
    const main = requireFromHere.resolve(def.packageName);
    let dir = path.dirname(main);
    for (let depth = 0; depth < 5; depth += 1) {
      const pkgJsonPath = path.join(dir, 'package.json');
      if (existsSync(pkgJsonPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf-8')) as { name?: unknown };
          if (pkg.name === def.packageName) {
            const candidate = path.join(dir, def.entry);
            if (existsSync(candidate)) return candidate;
            break; // Right package, wrong entry — walking further up is wrong.
          }
        } catch {
          // Unreadable package.json — keep walking up.
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Package not installed.
  }
  const cwdCandidate = path.resolve(process.cwd(), 'node_modules', def.packageName, def.entry);
  if (existsSync(cwdCandidate)) return cwdCandidate;
  return null;
}
