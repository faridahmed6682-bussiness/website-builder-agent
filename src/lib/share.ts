import { projectDirStem } from './projectStem';
/**
 * Preview share URL (Phase 6, H3) — pure, no DOM, unit-tested in node.
 *
 * Only a session-scoped preview is shareable. The shared
 * `/projects/index.html` fallback is not a real site, and without a
 * session there is nothing to share — both return null so the UI shows
 * the honest "no preview yet" state instead of a QR code for a
 * placeholder URL. A QR code is only ever rendered for the URL this
 * function returns.
 */
export function buildPreviewShareUrl(
  origin: string,
  previewUrl: string,
  sessionId: string | null,
): string | null {
  if (!sessionId) return null;
  const base = origin.replace(/\/$/, '');
  const trimmed = (previewUrl || '').trim();
  // R5 L1: compare the PATHNAME, not the raw string — App.tsx sets
  // the fallback preview URL with a `?t=` cache-buster, which
  // missed the bare-string guard below and was returned as the
  // placeholder URL (then QR-coded). The absolute form gets the
  // same treatment.
  let fallbackPath = '';
  try {
    fallbackPath = new URL(trimmed).pathname;
  } catch {
    fallbackPath = trimmed.split('?')[0];
  }
  // No usable preview path yet — the session's own index is the real URL.
  if (!trimmed || fallbackPath === '/projects/index.html' || fallbackPath === 'projects/index.html') {
    // R2-P3-S27-L8: a cloud-pulled id is only checked non-empty, so
    // encode it — an id containing `../`, `?` or `#` must not turn
    // the share/QR URL into a different path.
    return `${base}/projects/${projectDirStem(sessionId)}/index.html`;
  }
  // A20 M71: a non-http(s) preview URL (blob:, data:, javascript:,
  // …) is not shareable — it used to fall through to `${base}${path}`
  // and become a garbage link (`https://<origin>/blob:https://…`)
  // with a QR code for it. Treat like the no-session case.
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(trimmed);
  if (scheme && !/^https?:$/i.test(scheme[0])) return null;
  // A20 M72: strip the query string (at least the `?t=` cache-buster)
  // from /projects/ URLs, so shared links / QR codes are canonical
  // instead of changing on every turn. The iframe keeps its own
  // cache-busted previewUrl — only the shared URL is canonicalised.
  const stripProjectsQuery = (url: string): string => {
    try {
      const parsed = new URL(url);
      if (parsed.pathname.startsWith('/projects/')) {
        parsed.search = '';
        return parsed.toString();
      }
      return url;
    } catch {
      // Relative path: strip the query when it is a /projects/ path.
      const [pathPart] = url.split('?');
      return pathPart.startsWith('/projects/') ? pathPart : url;
    }
  };
  // Already absolute (e.g. a deployed Render URL) — use as-is, except
  // a /projects/ URL loses its query (see above).
  if (/^https?:\/\//i.test(trimmed)) return stripProjectsQuery(trimmed);
  const path = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return stripProjectsQuery(`${base}${path}`);
}
