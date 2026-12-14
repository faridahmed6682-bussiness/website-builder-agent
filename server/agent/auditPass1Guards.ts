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
export function isCrossSiteMutation(
  headers: Record<string, string | string[] | undefined>,
  host: string,
  allowedOrigins: readonly string[],
): boolean {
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

export const MAX_GENERATED_IMAGE_BYTES = 10 * 1024 * 1024;

/** A22-M2: sniff real image magic bytes; provider Content-Type and
 * file extension are not trusted. Returns the extension to store
 * under, or null for non-image / oversize payloads. */
export function generatedImageExtension(buf: Buffer): string | null {
  if (buf.length < 32 || buf.length > MAX_GENERATED_IMAGE_BYTES) return null;
  // Pass2 B16-L2: full signature + trailer structure, not prefix-only
  // (a polyglot header + junk no longer passes; a legitimate tiny
  // flat-colour PNG/GIF under 1 KB does).
  if (buf.length >= 45
    && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    && buf.toString('ascii', 12, 16) === 'IHDR'
    && buf.subarray(buf.length - 12).includes(Buffer.from('IEND'))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
    && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9) return 'jpg';
  const gifHead = buf.toString('ascii', 0, 6);
  if ((gifHead === 'GIF87a' || gifHead === 'GIF89a') && buf[buf.length - 1] === 0x3b) return 'gif';
  if (buf.length >= 20 && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WEBP'
    && buf.readUInt32LE(4) + 8 <= buf.length) return 'webp';
  return null;
}

/** A22-M2: session-scope a model-supplied image name so one session
 * cannot overwrite another's asset. A UUID name (already unique)
 * passes through unchanged. */
export function sessionScopedImageName(rawName: string, sessionId: string | undefined | null): string {
  const clean = rawName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'image';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clean)) return clean;
  const tag = sessionId
    ? crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 8)
    : 'shared';
  return `${clean}-${tag}`;
}

/** A22-H3: signed, expiring preview share token for one session.
 * Format `<expMs>.<hmacHex>`; verification is constant-time and
 * bound to the exact session segment. */
export function mintShareToken(secret: string, sessionSegment: string, ttlMs: number, nowMs: number = Date.now()): string {
  const exp = nowMs + ttlMs;
  const sig = crypto.createHmac('sha256', secret).update(`${sessionSegment}.${String(exp)}`).digest('hex');
  return `${String(exp)}.${sig}`;
}

export function verifyShareToken(
  secret: string,
  sessionSegment: string,
  token: string | undefined | null,
  nowMs: number = Date.now(),
): boolean {
  if (!token) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const exp = Number(token.slice(0, dot));
  const sig = token.slice(dot + 1);
  if (!Number.isFinite(exp) || exp < nowMs || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${sessionSegment}.${String(exp)}`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

/** A28-L2/L5: sliding-window bucket. Timestamps per key, pruned on
 * access; LRU order refreshed on hit so active buckets are not
 * evicted before idle ones. Peek-then-commit keeps dual-bucket
 * semantics: a refused request consumes neither bucket. */
export class SlidingWindowBuckets {
  private readonly hits = new Map<string, number[]>();
  private readonly maxEntries: number;
  constructor(maxEntries: number = 5000) { this.maxEntries = maxEntries; }

  /** Would `cost` more hits on every key fit inside the window? */
  peek(keys: readonly string[], max: number | readonly number[], windowMs: number, nowMs: number, cost: number = 1): { allowed: boolean; retryAfterSeconds: number } {
    let retryAfterSeconds = 0;
    keys.forEach((key, i) => {
      const keyMax = Array.isArray(max) ? (max[i] ?? max[0] ?? 0) : max;
      const arr = this.prune(key, windowMs, nowMs);
      if (arr.length + cost > keyMax) {
        const oldest = arr[0] ?? nowMs;
        retryAfterSeconds = Math.max(retryAfterSeconds, Math.ceil((oldest + windowMs - nowMs) / 1000));
      }
    });
    return { allowed: retryAfterSeconds === 0, retryAfterSeconds };
  }

  commit(keys: readonly string[], windowMs: number, nowMs: number, cost: number = 1): void {
    for (const key of keys) {
      const arr = this.prune(key, windowMs, nowMs);
      for (let i = 0; i < cost; i += 1) arr.push(nowMs);
      // Refresh LRU order on hit (A28-L5).
      this.hits.delete(key);
      this.hits.set(key, arr);
    }
    while (this.hits.size > this.maxEntries) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined || keys.includes(oldest)) break;
      this.hits.delete(oldest);
    }
  }

  check(keys: readonly string[], max: number | readonly number[], windowMs: number, nowMs: number = Date.now(), cost: number = 1): { allowed: boolean; retryAfterSeconds: number } {
    const verdict = this.peek(keys, max, windowMs, nowMs, cost);
    if (verdict.allowed) this.commit(keys, windowMs, nowMs, cost);
    return verdict;
  }

  private prune(key: string, windowMs: number, nowMs: number): number[] {
    const arr = this.hits.get(key);
    if (!arr) return [];
    const kept = arr.filter((t) => nowMs - t < windowMs);
    if (kept.length === 0) this.hits.delete(key);
    else if (kept.length !== arr.length) this.hits.set(key, kept);
    return kept;
  }
}
