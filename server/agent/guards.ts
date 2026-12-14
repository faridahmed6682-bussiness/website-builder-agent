// Canonical shared guards (C30-M2). Same-name helpers were re-rolled
// per module (isRecord x50 with two array semantics, errorMessage x13
// with/without key scrubbing, isPathInside x5 with one opposite
// argument order). New code imports from here; existing copies are
// migrated opportunistically — the F8 config test ratchets the
// duplicate-definition count so it can only shrink.
//
// Semantics, stated once:
// - isRecord: non-null object, ARRAYS ACCEPTED (the 39-copy majority;
//   JSON-object checks that must reject arrays use isPlainRecord).
// - isPlainRecord: non-null object, arrays rejected.
// - errorMessage: Error.message / string / fallback. Callers that
//   surface errors to clients must still scrub key material at the
//   boundary (keyScrub) — this helper does not scrub.
// - isPathInside(dir, target): lexical containment, dir FIRST,
//   equal counts as inside, filesystem root handled, sibling-prefix
//   ('/a/src-backup' vs '/a/src') is outside. Symlink-aware checks
//   stay in pathSafety.ts (canonicalInside).
import path from 'node:path';
import { scrubKeyMaterial } from './keyScrub.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function errorMessage(err: unknown, fallback = 'Unknown error'): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string' && err) return err;
  return fallback;
}

// Route-boundary error text: identical semantics to the five former
// route-file copies (scrubbed, 'Request failed.' fallback).
export function scrubbedErrorMessage(err: unknown): string {
  return scrubKeyMaterial(err instanceof Error && err.message ? err.message : 'Request failed.');
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isPathInside(dir: string, target: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(target));
  // Separator-aware: a child literally named '..foo' is INSIDE; only
  // '..' itself or a '../' prefix escapes. Root '/' works because
  // path.relative handles it (no '//' prefix trap).
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
