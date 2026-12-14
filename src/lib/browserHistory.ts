// Address history for the live browser tab (browser-parity Phase 6):
// the URLs the user / agent visited in live tabs, remembered in the
// browser's localStorage so the URL bar can offer them instead of
// retyping. Pure functions over a tiny storage interface — the panel
// passes localStorage, the tests pass a fake. Nothing leaves the
// browser: history is per-browser, never sent to the server.

/** localStorage key for the recent-address list. */
export const ADDRESS_HISTORY_KEY = 'nexus-live-browser-history';

/** How many recent addresses are kept (most recent first). */
export const MAX_ADDRESS_HISTORY = 10;

/** The storage surface the helpers need (localStorage shape). */
export interface AddressHistoryStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Query params that carry credentials/tokens — never persisted in
 * address history (R2-P2-S08-L5, owns deduped S27-L6). Matched on
 * the param name's segments so `access_token`/`reset-token`/`api_key`
 * are caught without dropping innocent params like `monkey`. */
const SENSITIVE_QUERY_PARAM = /(^|[_-])(token|password|passwd|passphrase|pass|pwd|secret|auth|api[_-]?key|access[_-]?key|key|jwt|otp|session|code|signature|sig|credential|reset)([_-]|$)/i;

/** R2-P3-S27-L2: split camelCase before segment matching, so
 * `accessToken`/`sessionId`/`authToken` are caught like their
 * snake_case forms (the segment regex alone persisted them verbatim). */
function isSensitiveQueryParam(name: string): boolean {
  const segmented = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2');
  return SENSITIVE_QUERY_PARAM.test(segmented);
}

/** A URL worth remembering: http(s) only, no about:blank, no empty
 * input. Fragments are dropped (same page, different anchor), and so
 * are URL credentials (`https://user:password@host/…`) and
 * token-bearing query params — history persists in localStorage and
 * is rendered back as suggestions, so secrets must never be the part
 * that persists. Loading old entries through here also cleans any
 * credentials stored before this fix. */
export function normalizeHistoryUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  parsed.hash = '';
  parsed.username = '';
  parsed.password = '';
  // Pass2 B07-L4: token-bearing PATH segments (magic-link /
  // password-reset tokens) must not persist either. A long opaque
  // segment, or a segment after a token-ish keyword segment, is
  // replaced; ordinary slugs/ids stay.
  {
    const segments = parsed.pathname.split('/');
    let afterKeyword = false;
    parsed.pathname = segments.map((seg) => {
      const decoded = (() => { try { return decodeURIComponent(seg); } catch { return seg; } })();
      // Pass3 C07-L3: compound keyword segments (reset-password,
      // magic-link, verify-email) count, and short-link prefixes
      // (/p/<token>) mark the next segment as token-bearing.
      const parts = decoded.toLowerCase().split(/[-_]+/);
      const keyword = parts.some((part) => /^(token|reset|magic|verify|auth|session|invite|confirm|activate|password|otp|code|key|secret|link|email)$/.test(part))
        || /^[a-z]$/i.test(decoded);
      const opaque = decoded.length >= 20 && /^[A-Za-z0-9._~+=-]+$/.test(decoded)
        && /[0-9]/.test(decoded) && /[A-Za-z]/.test(decoded);
      const drop = afterKeyword && decoded.length >= 6 && /^[A-Za-z0-9._~+=-]+$/.test(decoded);
      afterKeyword = keyword;
      return drop || opaque ? 'removed' : seg;
    }).join('/');
  }
  for (const key of [...parsed.searchParams.keys()]) {
    if (isSensitiveQueryParam(key)) { parsed.searchParams.delete(key); continue; }
    // Pass3 C07-L3: a long opaque value under an innocuous name is
    // still a token — drop it (JWTs included).
    const value = parsed.searchParams.get(key) || '';
    if (/^[A-Za-z0-9._~+=-]+$/.test(value)
      && ((value.length >= 24 && /[0-9]/.test(value) && /[A-Za-z]/.test(value)) || value.length >= 32)) {
      parsed.searchParams.delete(key);
    }
  }
  return parsed.toString();
}

/** R2-P2-S08-L3: normalise a bare hostname typed in the URL bar the
 * way a browser address bar does (`facebook.com` →
 * `https://facebook.com`). Anything already carrying a scheme is
 * returned untouched (the server-side allowlist still rejects
 * file:// etc.), as is text that does not look like a host. Mirrors
 * normalizeBrowserUrl in server/agent/browserWorker.ts (the panel
 * cannot import server code). */
export function normalizeBrowserUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'about:blank') return trimmed;
  // A scheme is left untouched — except host:port (`example.com:8080`,
  // `localhost:3000`), where the "scheme" is really the hostname.
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)
    && !/^[^\s/:]+\.[^\s/:]+:\d+(\/|\?|#|$)/.test(trimmed)
    && !/^localhost:\d+(\/|\?|#|$)/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (!/\s/.test(trimmed) && (/^[^\s/]+\.[^\s/]+/.test(trimmed) || /^localhost(:\d+)?(\/|\?|#|$)/i.test(trimmed))) return `https://${trimmed}`;
  return trimmed;
}

/** Read the stored history (most recent first). A missing / corrupt /
 * unavailable store reads as empty — history is best-effort. */
export function loadAddressHistory(store: AddressHistoryStore | null | undefined): string[] {
  if (!store) return [];
  try {
    const raw = store.getItem(ADDRESS_HISTORY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const entry of parsed) {
      const url = normalizeHistoryUrl(entry);
      if (url && !out.includes(url)) out.push(url);
      if (out.length >= MAX_ADDRESS_HISTORY) break;
    }
    // Pass2 B07-L4: rewrite storage after cleaning — old entries
    // were cleaned in memory only, leaving tokens on disk until a
    // new address was recorded.
    try {
      const cleaned = JSON.stringify(out);
      if (cleaned !== raw) store.setItem(ADDRESS_HISTORY_KEY, cleaned);
    } catch { /* best-effort */ }
    return out;
  } catch {
    return [];
  }
}

/** Record a visited URL: most recent first, de-duplicated, capped at
 * MAX_ADDRESS_HISTORY. A failing store is swallowed (history is
 * best-effort) and the new list is returned either way. */
export function recordAddress(store: AddressHistoryStore | null | undefined, rawUrl: unknown): string[] {
  const url = normalizeHistoryUrl(rawUrl);
  const current = loadAddressHistory(store);
  if (!url) return current;
  const next = [url, ...current.filter((u) => u !== url)].slice(0, MAX_ADDRESS_HISTORY);
  if (store) {
    try {
      store.setItem(ADDRESS_HISTORY_KEY, JSON.stringify(next));
    } catch {
      /* history is best-effort — a full/blocked store loses nothing else */
    }
  }
  return next;
}
