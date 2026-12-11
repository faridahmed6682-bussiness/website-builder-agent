// Canonical path helpers (A20 SECURITY cluster, H2, 2026-12-02).
//
// Confinement used to be lexical only (`path.resolve()` + a string
// prefix check): a symlink `projects/<own>/leak` → `data/` (or /etc,
// or ../../server.ts) passed every check, then reads/writes/deletes
// operated through it. These helpers canonicalize with realpath — the
// nearest existing ancestor for not-yet-existing files — and every
// confinement check must run against the canonical path.
//
// R2-P2-S13-H1 (also R2-P2-S20-M1): a BROKEN symlink (target does not
// exist yet) also throws ENOENT from realpath, so the old ancestor
// walk treated it as an ordinary missing file and returned
// `<real parent>/<link name>` — inside the root — even when the link
// pointed outside it. A subsequent create/write then followed the
// link and created the outside target. The walk now `lstat`s every
// component realpath cannot resolve: a symlink component is resolved
// through its `readlink` target (relative to the link's parent) plus
// the remaining suffix, whether or not that target exists. Only a
// genuinely absent component (lstat ENOENT/ENOTDIR) is re-appended
// lexically.
//
// Both functions NEVER throw: on any error other than a missing
// component (permission, symlink loop, …) they fall back to the
// lexical resolved path, so the caller's lexical check still applies.
// (A symlink loop falls back lexically, but any write through it
// fails with ELOOP rather than escaping.)

import fs from 'fs';
import path from 'path';

/** Cap on symlink hops followed while canonicalizing (a loop or an
 * absurd chain falls back to the lexical path instead of spinning). */
const MAX_SYMLINK_HOPS = 40;

/** Resolve symlinks for the nearest existing ancestor of `abs`,
 * appending the not-yet-existing remainder unchanged. Broken
 * symlinks are resolved through their targets (see header). */
export function canonicalizePath(abs: string): string {
  const resolved = path.resolve(abs);
  let cur = resolved;
  const rest: string[] = [];
  let hops = 0;
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return rest.length > 0 ? path.join(real, ...rest.reverse()) : real;
    } catch (err: unknown) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return resolved;
      // H1: distinguish a broken symlink from a missing file. lstat
      // does not follow the final component, so a dangling link is
      // visible here even though realpath threw ENOENT for it.
      let lst: fs.Stats | null = null;
      try {
        lst = fs.lstatSync(cur);
      } catch {
        lst = null; // genuinely absent (or an ancestor is a file)
      }
      if (lst?.isSymbolicLink()) {
        if (++hops > MAX_SYMLINK_HOPS) return resolved;
        let target: string;
        try {
          target = fs.readlinkSync(cur);
        } catch {
          return resolved;
        }
        const targetAbs = path.resolve(path.dirname(cur), target);
        cur = rest.length > 0 ? path.join(targetAbs, ...rest.reverse()) : targetAbs;
        rest.length = 0;
        continue;
      }
      if (lst) {
        // The component exists but is not a link and realpath still
        // failed (e.g. a permission error on an ancestor): join the
        // remainder onto it lexically rather than walking past an
        // existing component.
        return rest.length > 0 ? path.join(cur, ...rest.reverse()) : cur;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** True when the canonical form of `target` is `dir` itself or lives
 * under it. Both sides are canonicalized, so a symlinked component
 * escaping the root is refused even when the lexical path looks fine. */
export function canonicalInside(dir: string, target: string): boolean {
  const d = canonicalizePath(dir);
  const t = canonicalizePath(target);
  if (t === d) return true;
  // Root '/' has no `d + sep` prefix form ('//' never matches).
  return d === path.sep ? t.startsWith(path.sep) : t.startsWith(d + path.sep);
}
