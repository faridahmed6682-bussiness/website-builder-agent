// Audit Pass 1 (A01/A22/A28) shared guards — pure helpers so the
// security decisions are unit-testable without booting the server.
import crypto from 'node:crypto';

/** A22-C1: decode a static-mount path exactly once, the way
 * express.static/send will, and refuse anything whose decoding
 * changes segmentation (encoded '/' or '\'), carries NUL/control
 * chars, or is malformed. Guards must judge the decoded path. */
export function decodeStaticPath(raw: string): { ok: true; path: string } | { ok: false } {
  if (/%(?:2f|5c|00)/i.test(raw)) return { ok: false };
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { ok: false };
  }
  if (/[\0-\x1f\x7f\\]/.test(decoded)) return { ok: false };
  return { ok: true, path: decoded };
}

/** A01-M4: loopback socket check for the local-session bootstrap. */
export function isLoopbackAddress(addr: string | undefined | null): boolean {
  if (!addr) return false;
  const a = addr.toLowerCase().replace(/^::ffff:/, '');
  return a === '::1' || a === '127.0.0.1' || a.startsWith('127.');
}

/** A01-L10: a usable TCP port or null. */
export function validPort(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

/** A28-H5: trust one proxy hop only when explicitly opted in or on
 * Render (single-hop TLS termination, RENDER_EXTERNAL_URL set).
 * Everywhere else req.ip is the socket address and a caller-supplied
 * X-Forwarded-For cannot reset IP buckets. */
export function trustProxyEnabled(env: Record<string, string | undefined>): boolean {
  const flag = (env.TRUST_PROXY ?? '').trim().toLowerCase();
  if (flag === '1' || flag === 'true' || flag === 'yes') return true;
  if (flag === '0' || flag === 'false' || flag === 'no') return false;
  return Boolean((env.RENDER_EXTERNAL_URL ?? '').trim());
}

/** A01-L7: cross-site mutation check. Returns true when the request
 * must be refused: Sec-Fetch-Site: cross-site, an http(s) Origin
 * that is neither same-host nor allow-listed, or an opaque Origin
 * ('null' — e.g. a sandboxed preview iframe) without the pairing
 * header a real non-browser client presents. No Origin at all
 * (curl/app) passes — the pairing/owner gates still apply. */
/** Browser-extension origin (Chrome/Lemur/Firefox). A web page
 * cannot spoof this Origin; any installed extension can present
 * one, so this only lifts the CORS/cross-site fence — pairing and
 * owner gates still decide access. */
export function isExtensionOrigin(origin: unknown): boolean {
  return typeof origin === 'string'
    && /^(?:chrome|moz)-extension:\/\/[a-z0-9][a-z0-9-]{7,127}$/i.test(origin);
}

const BRIDGE_PATHS = new Set([
  '/api/auth/pair', '/api/auth/me', '/api/free/chat/completions',
  '/api/free/models', '/api/gemini/chat', '/api/gemini/cancel',
  '/api/gemini/answer-question', '/api/models/chain',
]);
export function isExtensionBridgePath(url: string): boolean {
  const path = normalizeRoutePath(url);
  return BRIDGE_PATHS.has(path) || /^\/api\/gemini\/turns\/[^/]+\/stream$/.test(path)
    || path === '/api/scan/sessions' || /^\/api\/scan\/sessions\/[^/]+$/.test(path);
}

export function isCrossSiteMutation(
  headers: Record<string, string | string[] | undefined>,
  host: string,
  allowedOrigins: readonly string[],
  url = '',
): boolean {
  if (isExtensionOrigin(headers.origin) && isExtensionBridgePath(url)) return false;
  const fetchSite = String(headers['sec-fetch-site'] ?? '').toLowerCase();
  if (fetchSite === 'cross-site') return true;
  const origin = headers.origin;
  if (typeof origin !== 'string' || origin === '') return false;
  if (origin === 'null') {
    const pairing = headers['x-nexus-pairing'];
    return !(typeof pairing === 'string' && pairing !== '');
  }
  if (allowedOrigins.includes(origin)) return false;
  return origin !== `https://${host}` && origin !== `http://${host}`;
}

const MAX_GENERATED_IMAGE_BYTES = 10 * 1024 * 1024;

/** A22-M2: sniff real image magic bytes; provider Content-Type and
 * file extension are not trusted. Returns the extension to store
 * under, or null for non-image / oversize payloads. */
export function generatedImageExtension(buf: Buffer): string | null {
  // C16-L1: floor is the sniff minimum (a tiny GIF is ~14 bytes),
  // trailers are exact — PNG IEND must be the final 12-byte chunk,
  // WebP RIFF size must equal the buffer length (no polyglot tail).
  if (buf.length < 14 || buf.length > MAX_GENERATED_IMAGE_BYTES) return null;
  if (buf.length >= 45
    && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    && buf.toString('ascii', 12, 16) === 'IHDR'
    && buf.readUInt32BE(buf.length - 12) === 0
    && buf.toString('ascii', buf.length - 8, buf.length - 4) === 'IEND') return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
    && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9) return 'jpg';
  const gifHead = buf.toString('ascii', 0, 6);
  if ((gifHead === 'GIF87a' || gifHead === 'GIF89a') && buf[buf.length - 1] === 0x3b) return 'gif';
  if (buf.length >= 20 && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WEBP'
    && buf.readUInt32LE(4) + 8 === buf.length) return 'webp';
  return null;
}

/** C16-M4/M7: header-only pixel dimensions (PNG IHDR / GIF LSD /
 * JPEG SOF / WebP VP8*) so generated + uploaded images get a pixel
 * cap server-side, not just a byte cap. Null = unrecognised. */
export function imageDimensionsFromHeader(buf: Buffer): { width: number; height: number } | null {
  const ascii = (o: number, n: number): string => buf.toString('ascii', o, o + n);
  if (buf.length >= 24 && buf[0] === 0x89 && ascii(1, 3) === 'PNG' && ascii(12, 4) === 'IHDR') {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 10 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    const kind = ascii(12, 4);
    if (kind === 'VP8X') {
      return {
        width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
        height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
      };
    }
    if (kind === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    if (kind === 'VP8 ') {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    return null;
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let o = 2;
    while (o + 9 < buf.length) {
      if (buf[o] !== 0xff) return null;
      const marker = buf[o + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: buf.readUInt16BE(o + 7), height: buf.readUInt16BE(o + 5) };
      }
      const len = buf.readUInt16BE(o + 2);
      if (len < 2) return null;
      o += 2 + len;
    }
  }
  return null;
}
export const MAX_GENERATED_IMAGE_PIXELS = 16_000_000;
export const MAX_UPLOAD_IMAGE_PIXELS = 40_000_000;

/** A22-M2: session-scope a model-supplied image name so one session
 * cannot overwrite another's asset. A UUID name (already unique)
 * passes through unchanged. Pass2 B22-M8: the suffix is a fresh UUID,
 * not a hash of the session id — the old 8-hex tag was guessable by
 * anyone who knew (or could enumerate) a session id, and /generated
 * is served without ownership. sessionId is kept for call-site
 * compatibility only. */
export function sessionScopedImageName(rawName: string, sessionId?: string | undefined | null): string {
  void sessionId;
  const clean = rawName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'image';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clean)) return clean;
  return `${clean}-${crypto.randomUUID()}`;
}

/** A22-H3 + Pass2 B22-M2: signed, expiring preview share token for
 * one session, bound to the session's recorded OWNER and a per-session
 * revocation epoch. Format `<expMs>.<epoch>.<hmacHex>`; verification
 * is constant-time. Changing the owner or bumping the epoch (revoke
 * endpoint) invalidates every outstanding link. Pre-Pass2 two-part
 * tokens are rejected — outstanding links (max 7 days) must be
 * re-minted. */
export function mintShareToken(
  secret: string,
  sessionSegment: string,
  ttlMs: number,
  nowMs: number = Date.now(),
  ownerKey: string = '',
  epoch: number = 0,
): string {
  const exp = nowMs + ttlMs;
  const sig = crypto.createHmac('sha256', secret)
    .update(`v2.${sessionSegment}.${ownerKey}.${String(epoch)}.${String(exp)}`)
    .digest('hex');
  return `${String(exp)}.${String(epoch)}.${sig}`;
}

export function verifyShareToken(
  secret: string,
  sessionSegment: string,
  token: string | undefined | null,
  nowMs: number = Date.now(),
  ownerKey: string = '',
  epoch: number = 0,
): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const exp = Number(parts[0]);
  const tokenEpoch = Number(parts[1]);
  const sig = parts[2] ?? '';
  if (!Number.isFinite(exp) || exp < nowMs) return false;
  if (!Number.isInteger(tokenEpoch) || tokenEpoch !== epoch) return false;
  if (!/^[0-9a-f]{64}$/.test(sig)) return false;
  const expected = crypto.createHmac('sha256', secret)
    .update(`v2.${sessionSegment}.${ownerKey}.${String(epoch)}.${String(exp)}`)
    .digest('hex');
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

/** Pass2 B22-M2: expiry embedded in a share token (for cookie maxAge
 * = remaining token life), or null when unparseable. */
export function shareTokenExpiry(token: string | undefined | null): number | null {
  if (!token) return null;
  const exp = Number(token.split('.')[0]);
  return Number.isFinite(exp) && exp > 0 ? exp : null;
}

/** A28-L2/L5: sliding-window bucket. Timestamps per key, pruned on
 * access; LRU order refreshed on hit so active buckets are not
 * evicted before idle ones. Peek-then-commit keeps dual-bucket
 * semantics: a refused request consumes neither bucket. */
export class SlidingWindowBuckets {
  // Pass3 C28-L3: head-index deque per key — prune used to filter the
  // whole timestamp array on EVERY peek/check (the 6000-hit global
  // bucket made the guard itself a CPU amplifier at connection rate).
  private readonly hits = new Map<string, { arr: number[]; head: number }>();
  private readonly maxEntries: number;
  constructor(maxEntries: number = 5000) { this.maxEntries = maxEntries; }

  /** Would `cost` more hits on every key fit inside the window?
   * Pass2 B28-L1: cost is clamped to the smallest key max — a cost
   * above max could NEVER fit, so the caller got a permanent 429
   * with a misleading retry-after. Retry-after is when enough hits
   * age out for THIS cost, not when the oldest hit ages out.
   * Pass2 B28-L2: peeking an existing key refreshes its LRU position
   * so refused-but-active buckets are not evicted before idle ones. */
  peek(keys: readonly string[], max: number | readonly number[], windowMs: number, nowMs: number = Date.now(), cost: number = 1): { allowed: boolean; retryAfterSeconds: number } {
    const maxima = keys.map((_, i) => (Array.isArray(max) ? (max[i] ?? max[0] ?? 0) : max));
    const minMax = maxima.length > 0 ? Math.min(...maxima) : cost;
    const effCost = minMax > 0 ? Math.min(cost, minMax) : cost;
    let retryAfterSeconds = 0;
    keys.forEach((key, i) => {
      const keyMax = maxima[i] ?? 0;
      const entry = this.prune(key, windowMs, nowMs);
      const count = entry.arr.length - entry.head;
      if (count > 0 && this.hits.has(key)) {
        this.hits.delete(key);
        this.hits.set(key, entry);
      }
      if (count + effCost > keyMax) {
        const idx = Math.min(count - 1, Math.max(0, count + effCost - keyMax - 1));
        const freeing = entry.arr[entry.head + idx] ?? nowMs;
        retryAfterSeconds = Math.max(retryAfterSeconds, Math.max(1, Math.ceil((freeing + windowMs - nowMs) / 1000)));
      }
    });
    return { allowed: retryAfterSeconds === 0, retryAfterSeconds };
  }

  commit(keys: readonly string[], windowMs: number, nowMs: number, cost: number = 1): void {
    for (const key of keys) {
      const entry = this.prune(key, windowMs, nowMs);
      for (let i = 0; i < cost; i += 1) entry.arr.push(nowMs);
      // Refresh LRU order on hit (A28-L5).
      this.hits.delete(key);
      this.hits.set(key, entry);
    }
    while (this.hits.size > this.maxEntries) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined || keys.includes(oldest)) break;
      this.hits.delete(oldest);
    }
  }

  check(keys: readonly string[], max: number | readonly number[], windowMs: number, nowMs: number = Date.now(), cost: number = 1): { allowed: boolean; retryAfterSeconds: number } {
    // Pass2 B28-L1: commit the same clamped cost peek judged.
    const maxima = keys.map((_, i) => (Array.isArray(max) ? (max[i] ?? max[0] ?? 0) : max));
    const minMax = maxima.length > 0 ? Math.min(...maxima) : cost;
    const effCost = minMax > 0 ? Math.min(cost, minMax) : cost;
    const verdict = this.peek(keys, max, windowMs, nowMs, effCost);
    if (verdict.allowed) this.commit(keys, windowMs, nowMs, effCost);
    return verdict;
  }

  private prune(key: string, windowMs: number, nowMs: number): { arr: number[]; head: number } {
    let entry = this.hits.get(key);
    if (!entry) {
      entry = { arr: [], head: 0 };
      return entry;
    }
    // Timestamps are appended in nondecreasing order, so expiry is a
    // head walk, not a full filter.
    while (entry.head < entry.arr.length && nowMs - (entry.arr[entry.head] ?? 0) >= windowMs) {
      entry.head += 1;
    }
    if (entry.head >= entry.arr.length) {
      this.hits.delete(key);
      return { arr: [], head: 0 };
    }
    // Compact occasionally so a long-lived hot key does not retain
    // its whole history behind the head index.
    if (entry.head >= 1024 && entry.head * 2 >= entry.arr.length) {
      entry.arr = entry.arr.slice(entry.head);
      entry.head = 0;
    }
    return entry;
  }
}

/** Pass2 B28-H1: canonical route path for throttle/gate
 * classification. Express routing is case-insensitive and
 * trailing-slash tolerant, and absolute-form request targets route
 * too — classification on the raw originalUrl let `/API/CHAT`,
 * `/api/chat/` or `http://host/api/chat` fall into the generous
 * general bucket. Normalise: absolute-form → pathname, strip query,
 * resolve dot segments, collapse duplicate slashes, lowercase, strip
 * trailing slash (except root). Percent-escapes are left as-is
 * (Express matches literal segments; `%2F` does not become `/`). */
export function normalizeRoutePath(rawUrl: string | undefined | null): string {
  let raw = typeof rawUrl === 'string' && rawUrl ? rawUrl : '/';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      raw = new URL(raw).pathname;
    } catch {
      raw = '/';
    }
  } else {
    const q = raw.indexOf('?');
    if (q >= 0) raw = raw.slice(0, q);
    const h = raw.indexOf('#');
    if (h >= 0) raw = raw.slice(0, h);
  }
  if (!raw.startsWith('/')) raw = `/${raw}`;
  // Resolve dot segments the way URL parsing does, without decoding.
  const out: string[] = [];
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { out.pop(); continue; }
    out.push(seg);
  }
  return `/${out.join('/')}`.toLowerCase();
}

/** Pass2 B28-M1/H3: throttle identity for an IP. IPv6 addresses are
 * aggregated to their /64 (a single host routinely owns the whole
 * /64, so per-/128 buckets were rotation-trivial); IPv4-mapped IPv6
 * is unwrapped. Returns 'unknown' for empty input. */
export function throttleIpKey(ip: string | undefined | null): string {
  let a = (ip ?? '').trim().toLowerCase();
  if (!a) return 'unknown';
  if (a.startsWith('::ffff:')) a = a.slice('::ffff:'.length);
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  if (!a.includes(':')) return a;
  // Expand IPv6 to 8 groups (handles :: compression; embedded IPv4
  // tail counts as two groups).
  let tail: number[] = [];
  let head = a;
  const lastColon = a.lastIndexOf(':');
  const lastPart = a.slice(lastColon + 1);
  if (lastPart.includes('.')) {
    const octets = lastPart.split('.').map((n) => Number(n));
    if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      tail = [((octets[0] ?? 0) << 8) | (octets[1] ?? 0), ((octets[2] ?? 0) << 8) | (octets[3] ?? 0)];
      head = a.slice(0, lastColon);
    }
  }
  const halves = head.split('::');
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length > 1 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const groups: string[] = [...left];
  const missing = 8 - tail.length - left.length - right.length;
  for (let i = 0; i < Math.max(0, missing); i += 1) groups.push('0');
  groups.push(...right);
  const first4 = groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16));
  while (first4.length < 4) first4.push('0');
  return `${first4.join(':')}::/64`;
}

/** Pass2 B28-H3: client IP from X-Forwarded-For when (and only when)
 * a trusted proxy appends it — the LAST entry is the one the proxy
 * itself observed; earlier entries are caller-supplied. Falls back
 * to the socket address. */
export function clientIpFromForwarded(
  forwardedFor: string | string[] | undefined,
  socketAddress: string | undefined | null,
  trustProxy: boolean,
): string {
  if (trustProxy && forwardedFor) {
    const raw = Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor;
    const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
    const last = parts[parts.length - 1];
    if (last) return last;
  }
  return socketAddress ?? 'unknown';
}

/** Pass2 B28-L4: rate-limited error logger — first `maxPerWindow`
 * lines per window pass, the rest are counted and summarised once,
 * so a flood of body-parse/5xx errors cannot fill the log (and the
 * CPU that formats it) unbounded. */
export function makeLogLimiter(
  log: (line: string) => void,
  maxPerWindow: number = 20,
  windowMs: number = 60_000,
): (line: string) => void {
  let windowStart = 0;
  let emitted = 0;
  let suppressed = 0;
  let summaryTimer: ReturnType<typeof setTimeout> | null = null;
  const flushSummary = (): void => {
    summaryTimer = null;
    if (suppressed > 0) log(`[log-limiter] suppressed ${String(suppressed)} similar error line(s) in the last window`);
    suppressed = 0;
    emitted = 0;
    windowStart = Date.now();
  };
  return (line: string) => {
    const now = Date.now();
    if (now - windowStart >= windowMs) {
      if (summaryTimer) { clearTimeout(summaryTimer); summaryTimer = null; }
      if (suppressed > 0) log(`[log-limiter] suppressed ${String(suppressed)} similar error line(s) in the last window`);
      windowStart = now;
      emitted = 0;
      suppressed = 0;
    }
    if (emitted < maxPerWindow) {
      emitted += 1;
      log(line);
    } else {
      suppressed += 1;
      // Pass3 C28-L5: the summary used to wait for the NEXT call
      // after the window — a flood that simply stopped never got
      // its suppressed count reported.
      if (!summaryTimer) {
        summaryTimer = setTimeout(flushSummary, Math.max(1, windowStart + windowMs - now));
        summaryTimer.unref?.();
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Pass3 F1 helpers (C01/C22/C28)
// ---------------------------------------------------------------------------

/** Pass3 C01-M1/C28-H3: peek BOTH bucket sets, commit BOTH only when
 * both allow. The old apiGuard committed the global ceiling first and
 * then asked the per-IP/pairing buckets — one IP at its own cap kept
 * burning the global budget on refused requests and locked the whole
 * route family for every visitor. */
export function checkTwoBucketSets(
  first: SlidingWindowBuckets, firstKeys: readonly string[], firstMaxima: number | readonly number[],
  second: SlidingWindowBuckets, secondKeys: readonly string[], secondMaxima: number | readonly number[],
  windowMs: number, nowMs: number = Date.now(),
): { allowed: boolean; retryAfterSeconds: number } {
  const a = first.peek(firstKeys, firstMaxima, windowMs, nowMs);
  if (!a.allowed) return a;
  const b = second.peek(secondKeys, secondMaxima, windowMs, nowMs);
  if (!b.allowed) return b;
  first.commit(firstKeys, windowMs, nowMs);
  second.commit(secondKeys, windowMs, nowMs);
  return { allowed: true, retryAfterSeconds: 0 };
}

/** Pass3 C28-H1: resolve dot segments WITHOUT lowercasing (project
 * stems are case-sensitive) so /random/../assets/bundle.js keys its
 * throttle bucket as "assets", not as a fresh random segment.
 * Express req.path is already percent-decoded. */
export function normalizeStaticSegment(urlPath: string): string {
  const parts: string[] = [];
  for (const part of urlPath.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { parts.pop(); continue; }
    parts.push(part);
  }
  return parts[0] ?? '';
}

/** Pass3 C28-H1/C22-M8/C01-L2: a share bucket key exists ONLY when a
 * presented share token actually verifies for the normalized
 * segment. Any `?share=x` (or a cookie-name substring) used to
 * self-assert share-ness: rotating the segment minted a fresh
 * 1200/min bucket, and fake-share requests drained a real segment's
 * bucket. Returns the bucket key or null (caller falls back to the
 * per-IP anonymous bucket). Keyed segment+IP so even a valid link
 * cannot be used from many IPs to drain one shared bucket, and one
 * IP cannot exhaust a real segment for its other viewers. */
export function verifiedShareBucketKey(
  urlPath: string,
  presentedToken: string | null,
  ipKey: string,
  verify: (segment: string, token: string) => boolean,
): string | null {
  if (!presentedToken) return null;
  const segment = normalizeStaticSegment(urlPath);
  if (!segment) return null;
  if (!verify(segment, presentedToken)) return null;
  return `share:${segment}:${ipKey}`;
}

export type ApiGuardFamily =
  | 'health' | 'ready' | 'chat' | 'liveStart' | 'live' | 'writeFiles'
  | 'fileRead' | 'writeMeta' | 'authSignin' | 'authPair' | 'heavy'
  | 'generalPost' | 'generalGet';

/** Pass3 C28-M8: route-family classification for the apiGuard dual
 * throttle, extracted pure so a route-table test can assert every
 * mutating route is classified. Heavy routes used to hide in the
 * 300/min general bucket: version restore, share mint/revoke,
 * router keys/secrets, GitHub PAT routes, server-data delete,
 * voice, jobs, deploy. `url` must already be normalizeRoutePath()
 * output. Existing family assignments are preserved; only the
 * finding's gaps moved. */
export function apiGuardFamily(url: string, method: string): ApiGuardFamily {
  const isGet = method === 'GET' || method === 'HEAD';
  if (url === '/api/health') return 'health';
  if (url === '/api/ready') return 'ready';
  if (url === '/api/gemini/chat' && method === 'POST') return 'chat';
  // Free-lane completions spend server lane quota like a chat turn,
  // never the 300/min generalPost bucket.
  if (url === '/api/free/chat/completions' && method === 'POST') return 'chat';
  // Model list verifies a Firebase token per hit — heavy bucket,
  // never the 1200/min generalGet bucket. HEAD included: Express
  // serves HEAD through the app.get handler (auth included), so a
  // HEAD-only check would leave the same token-verify work in the
  // loose generalGet bucket.
  if (url === '/api/free/models' && isGet) return 'heavy';
  if (url === '/api/browser/live/start') return 'liveStart';
  if (url.startsWith('/api/browser/live/')) return 'live';
  if (url === '/api/tools/file-read') return 'fileRead';
  if (
    (url.startsWith('/api/tools/file-') && url !== '/api/tools/file-read')
    || url === '/api/tools/move-file'
    || url === '/api/tools/list-dir'
    || url.endsWith('/restore-files')
    || url.endsWith('/clone')
    || /\/versions\/[^/]+\/restore$/.test(url)
    || (url.endsWith('/server-data') && method === 'DELETE')
  ) return 'writeFiles';
  if (
    url === '/api/memory' || url.startsWith('/api/persona')
    || url.startsWith('/api/chat-memory') || url.startsWith('/api/memory/')
    || url.startsWith('/api/handoff')
    || url.startsWith('/api/per-chat-memory')
    || url === '/api/models/preferences'
  ) return 'writeMeta';
  if (
    url === '/api/google/signin' || url === '/api/google/disconnect'
    || url === '/api/google/account-switch'
    || url === '/api/github/oauth/start' || url === '/api/github/oauth/callback'
    || url === '/api/github/connect-pat' || url === '/api/github/verify-token'
    || url === '/api/github/disconnect'
  ) return 'authSignin';
  if (url.startsWith('/api/auth/')) return 'authPair';
  if (
    url === '/api/github/sync' || url === '/api/tools/git-commit'
    || url === '/api/tools/detect-secrets' || url === '/api/models/refresh'
    || url.startsWith('/api/firebase/') || url.startsWith('/api/mcp/config')
    || url.startsWith('/api/mcp/tools/')
    || url === '/api/verify/build'
    || url === '/api/tools/restart-server' || url === '/api/tools/set-env-variable'
    || url === '/api/tools/execute-sql-query' || url === '/api/tools/manage-task'
    || url.startsWith('/api/cloud/sessions')
    || (url.startsWith('/api/skills') && !isGet)
    || url === '/api/tools/claw-status' || url === '/api/memory/sync'
    || url.startsWith('/api/router/keys')
    || url.startsWith('/api/secrets')
    || /\/share-token(\/revoke)?$/.test(url)
    || url.startsWith('/api/voice/')
    // WhatsApp pairing/tools verify a Firebase token per hit.
    || url.startsWith('/api/whatsapp/')
    || url === '/api/jobs'
    || url === '/api/deploy' || url.startsWith('/api/deploy/')
    || url === '/api/projects/deploy-html'
    || url === '/api/system-logs'
  ) return 'heavy';
  return isGet ? 'generalGet' : 'generalPost';
}

/** Pass3 C01-H2/C28-H2: reservation ledger with a TTL reaper
 * backstop. Route handlers release in finally blocks, but any path
 * that still misses a release (a throw between reserve and try, a
 * future route forgetting) used to leak quota until restart. Every
 * reservation now carries an expiry; expired ones are reaped and
 * their counters returned. Release is idempotent. */
export class ReservationLedger {
  private readonly entries = new Map<number, { amounts: Map<string, number>; expiresAt: number }>();
  private readonly totals = new Map<string, number>();
  private nextId = 1;
  private readonly ttlMs: number;
  constructor(ttlMs: number = 10 * 60_000) { this.ttlMs = ttlMs; }

  total(key: string): number { return this.totals.get(key) ?? 0; }
  get size(): number { return this.entries.size; }

  reserve(amounts: ReadonlyMap<string, number>, nowMs: number = Date.now()): number {
    this.reap(nowMs);
    const id = this.nextId;
    this.nextId += 1;
    const copy = new Map<string, number>();
    for (const [key, amount] of amounts) {
      if (amount === 0) continue;
      copy.set(key, amount);
      this.totals.set(key, this.total(key) + amount);
    }
    this.entries.set(id, { amounts: copy, expiresAt: nowMs + this.ttlMs });
    return id;
  }

  /** Returns true when this call actually released (first release). */
  release(id: number): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    for (const [key, amount] of entry.amounts) {
      this.totals.set(key, Math.max(0, this.total(key) - amount));
    }
    return true;
  }

  /** Release every expired reservation; returns how many were reaped. */
  reap(nowMs: number = Date.now()): number {
    let reaped = 0;
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) {
        this.release(id);
        reaped += 1;
      }
    }
    return reaped;
  }
}
