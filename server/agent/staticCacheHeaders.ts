// Static cache-header policy (RAM Wave 2 S13, findings R11 F6).
//
// express.static/send already stream bodies and emit ETags; the old
// mounts just never let browsers keep anything (`max-age=0` on dist/
// and /generated), so every fallback page load / generated-image view
// revalidated or re-streamed every byte through Node on Render Free.
//
// Policy:
//  - dist/assets/* are content-hashed by Vite -> immutable for a year.
//  - dist index.html / sw.js / manifest must revalidate (no-cache) so a
//    deploy or service-worker update is picked up immediately; the
//    ETag send emits still turns an unchanged revalidation into a 304.
//  - /generated images are immutable ONLY when UUID-named (the two
//    generators mint `image-<uuid>.<ext>` / `img_<uuid>.<ext>` and
//    never reuse a name). A model-supplied ImageName can be
//    overwritten in place, so those get a bounded 1-day cache instead.
//  - /projects preview keeps its existing no-store headers — that is
//    a pending privacy decision (R11 F6), deliberately untouched here.
//
// Kept in its own module so server.ts only gains one-line wirings
// (the Cloudflare-split branch also touches frontend serving).

import path from 'node:path';

export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const NO_CACHE_CONTROL = 'no-cache';
export const GENERATED_NAMED_CACHE_CONTROL = 'private, max-age=86400';
export const GENERATED_IMMUTABLE_CACHE_CONTROL = 'private, max-age=604800, immutable'; // B16-L6: matches the 7-day TTL

/** Minimal structural type so this module needs no express import. */
interface HeaderSink {
  setHeader(name: string, value: string): void;
}

function baseName(filePath: string): string {
  return filePath.split(/[\\/]/).pop() ?? '';
}

/** Cache-Control for one file under the built frontend (dist/), or
 * null to leave serve-static's default (`public, max-age=0`). */
export function distCacheControl(filePath: string, distPath: string): string | null {
  const base = baseName(filePath).toLowerCase();
  // Revalidation wins over the hashed-asset rule: an index/sw/manifest
  // name is never content-addressed, wherever it sits.
  if (
    base === 'index.html' ||
    base === 'sw.js' ||
    base === 'manifest.json' ||
    base.endsWith('.webmanifest')
  ) {
    return NO_CACHE_CONTROL;
  }
  const rel = path.relative(distPath, filePath);
  const segments = rel.split(/[\\/]/);
  if (segments[0] === 'assets' && segments.length > 1 && segments[1]) {
    return IMMUTABLE_CACHE_CONTROL;
  }
  return null;
}

/** True for the UUID-shaped names the image generators mint:
 * `image-<uuid>.<ext>` (nexusTools) and `img_<uuid>.<ext>`
 * (geminiService default). Anything else may be overwritten. */
export function isUuidGeneratedName(name: string): boolean {
  // Pass1 A16-L1: current names are image-<8hex-sessionTag>-<uuid>.<ext>.
  return /^(?:image-(?:[of]-)?(?:[0-9a-f]{8}|shared)-|image-|img_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.[a-z0-9]+)?$/i.test(
    baseName(name),
  );
}

/** Cache-Control for one file under public/generated/. */
export function generatedCacheControl(filePath: string): string {
  // A22-M1/A28-M9: generated images are per-user content — private
  // cache only, never shared-cacheable.
  return isUuidGeneratedName(filePath)
    ? GENERATED_IMMUTABLE_CACHE_CONTROL
    : GENERATED_NAMED_CACHE_CONTROL;
}

/** True when a request that fell through express.static is asking for
 * a static file (hashed asset or any extension-bearing path), so the
 * SPA catch-all must 404 instead of answering HTML 200 — a stale tab
 * after a deploy otherwise loads index.html as its JS bundle, and a
 * missing sw.js/manifest silently becomes an HTML document. */
export function isMissingStaticAssetPath(pathname: string): boolean {
  if (pathname === '/assets' || pathname.startsWith('/assets/')) return true;
  const last = pathname.split('/').pop() ?? '';
  return /\.[a-z0-9]{1,16}$/i.test(last);
}

/** express.static `setHeaders` for the dist/ mount. */
export function distStaticSetHeaders(
  distPath: string,
): (res: HeaderSink, filePath: string) => void {
  return (res, filePath) => {
    const cacheControl = distCacheControl(filePath, distPath);
    if (cacheControl) res.setHeader('Cache-Control', cacheControl);
  };
}

/** express.static `setHeaders` for the /generated mount. */
export function generatedStaticSetHeaders(res: HeaderSink, filePath: string): void {
  res.setHeader('Cache-Control', generatedCacheControl(filePath));
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

/** Weak ETag for a dist file from its stat (B15-L5). The hand-rolled
 * gzip path used to send no ETag/Last-Modified at all, so no-cache
 * index.html/sw.js re-downloaded in full on every revalidation
 * instead of answering 304. */
export function distFileEtag(size: number, mtimeMs: number): string {
  return `W/"${String(size)}-${String(Math.floor(mtimeMs))}"`;
}

/** True when the request's validators match the file (304). */
export function distNotModified(
  headers: Record<string, string | string[] | undefined>,
  size: number,
  mtimeMs: number,
): boolean {
  const inm = headers['if-none-match'];
  if (typeof inm === 'string' && inm) {
    const etag = distFileEtag(size, mtimeMs);
    return inm.split(',').some((v) => v.trim() === etag || v.trim() === '*');
  }
  const ims = headers['if-modified-since'];
  if (typeof ims === 'string' && ims) {
    const since = Date.parse(ims);
    return Number.isFinite(since) && Math.floor(mtimeMs / 1000) <= Math.floor(since / 1000);
  }
  return false;
}
