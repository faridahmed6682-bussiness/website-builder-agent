// SSRF allowlist + redirect-safe fetch (R2 S01 L-3, R3 S01 M-3).
//
// R2 closed the direct hole: fetchUrlRefusal refuses private/loopback/
// link-local targets before any server-side fetch. R3 M-3 closes the
// redirect hole: every server fetch used undici's default
// `redirect: 'follow'`, so a public URL that 302-redirected to
// http://127.0.0.1:<port>/… or http://169.254.169.254/… was
// followed with no second check. fetchAllowlisted fetches with
// `redirect: 'manual'` and re-runs the allowlist on EVERY redirect
// target (max 5 hops), so a redirect can only land on another public
// URL. Cross-origin redirects also drop Authorization/Cookie headers
// (undici does this for followed redirects; manual following must do
// it explicitly) so a credentialed self-fetch can never leak its
// token to the redirect target.
//
// TOCTOU note (still open): the hostname is resolved at check time
// and re-resolved at fetch time, so a rebinding name can pass the
// check with a public answer and fetch with a private one. Closing
// that needs a custom dispatcher that pins the resolved IP —
// fetchAllowlisted does not do that; it closes the redirect bypass,
// which is the deterministic, always-exploitable hole.
//
// This is a leaf module (node:dns / node:net only): both server.ts
// and server/agent/geminiService.ts import it. They could not share
// the functions before because server.ts imports geminiService.ts.

import dns from 'node:dns';
import net from 'node:net';

/** Expand an IPv6 address to its 8 numeric groups, or null when it
 * does not parse. Handles every spelling: dotted tail
 * (`::ffff:127.0.0.1`), hex (`::ffff:7f00:1`), expanded forms
 * (`0:0:0:0:0:ffff:127.0.0.1`), and a zone id (`fe80::1%eth0` —
 * stripped, the address itself is what is judged). */
function expandIpv6Groups(ip: string): number[] | null {
  const low = ip.toLowerCase().split('%')[0] as string;
  // A trailing dotted quad becomes two hex groups.
  let addr = low;
  const dotAt = low.lastIndexOf('.');
  if (dotAt >= 0) {
    const colonAt = low.lastIndexOf(':', dotAt);
    if (colonAt < 0) return null;
    const quad = low.slice(colonAt + 1).split('.');
    if (quad.length !== 4) return null;
    const nums = quad.map(Number);
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    addr = `${low.slice(0, colonAt)}:${((nums[0] as number) * 256 + (nums[1] as number)).toString(16)}:${((nums[2] as number) * 256 + (nums[3] as number)).toString(16)}`;
  }
  // Expand '::' to the full 8 groups.
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? (halves[0] as string).split(':') : [];
    const right = halves[1] ? (halves[1] as string).split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = addr.split(':');
  }
  if (groups.length !== 8) return null;
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  const vals = groups.map((g) => parseInt(g, 16));
  if (vals.some((v) => !Number.isInteger(v) || v < 0 || v > 0xffff)) return null;
  return vals;
}

/** Dotted form of the IPv4 in two 16-bit groups. */
function ipv4FromGroups(hi: number, lo: number): string {
  return `${String(hi >> 8)}.${String(hi & 0xff)}.${String(lo >> 8)}.${String(lo & 0xff)}`;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const a = parts[0] as number;
    const b = parts[1] as number;
    const c = parts[2] as number;
    if (a === 10) return true; // private
    if (a === 127) return true; // loopback
    if (a === 172 && b >= 16 && b <= 31) return true; // private
    if (a === 192 && b === 168) return true; // private
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    // R2-P2-S08-L1: CGNAT/shared address space (100.64.0.0/10) is
    // used for cloud-internal addressing — a DNS answer there is not
    // a public target.
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 special-purpose
    // Documentation ranges (TEST-NET-1/2/3) are never real targets.
    if (a === 192 && b === 0 && c === 2) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    // Note: 198.18.0.0/15 (benchmarking) is deliberately NOT listed —
    // fake-IP resolvers on some networks answer public names with
    // 198.18.x.x, so blocking it would refuse every hostname there;
    // it is not a private target on the worker either.
    if (a === 0 || a >= 224) return true; // "this host" / multicast / reserved
    return false;
  }
  if (net.isIPv6(ip.split('%')[0] as string)) {
    // R2-P2-S08-L1: judge numerically from the expanded groups — the
    // old exact-string '::1'/'::' tests missed the expanded spellings
    // (0:0:0:0:0:0:0:1), and the fe8/fc prefix tests only worked for
    // the compressed spelling.
    const vals = expandIpv6Groups(ip);
    if (vals === null) return true; // unparseable IPv6: refuse, never wave through
    const g0 = vals[0] as number;
    // Unspecified (::) and loopback (::1), any spelling.
    if (vals.every((v) => v === 0)) return true;
    if (vals.slice(0, 7).every((v) => v === 0) && vals[7] === 1) return true;
    // IPv4-mapped IPv6 (::ffff:0:0/96) — judge the embedded IPv4, in
    // any spelling (R2-P1-S08-L8).
    if (vals.slice(0, 5).every((v) => v === 0) && vals[5] === 0xffff) {
      return isPrivateOrReservedIp(ipv4FromGroups(vals[6] as number, vals[7] as number));
    }
    // NAT64 well-known prefix (64:ff9b::/96) embeds an IPv4 in the
    // last 32 bits — judge that, so 64:ff9b::7f00:1 is loopback.
    if (g0 === 0x0064 && vals[1] === 0xff9b && vals.slice(2, 6).every((v) => v === 0)) {
      return isPrivateOrReservedIp(ipv4FromGroups(vals[6] as number, vals[7] as number));
    }
    // Pass1 A07-M2: local-use NAT64 (64:ff9b:1::/48, RFC 8215) embeds
    // the IPv4 in bits 48-80; judge it like the well-known prefix.
    if (g0 === 0x0064 && vals[1] === 0xff9b && vals[2] === 0x0001) {
      return isPrivateOrReservedIp(ipv4FromGroups(vals[3] as number, vals[4] as number));
    }
    // IPv4-translated SIIT (::ffff:0:0:0/96) and deprecated
    // IPv4-compatible (::a.b.c.d) — judge the embedded IPv4.
    if (vals.slice(0, 4).every((v) => v === 0) && vals[4] === 0xffff && vals[5] === 0) {
      return isPrivateOrReservedIp(ipv4FromGroups(vals[6] as number, vals[7] as number));
    }
    if (vals.slice(0, 6).every((v) => v === 0)) {
      return isPrivateOrReservedIp(ipv4FromGroups(vals[6] as number, vals[7] as number));
    }
    // 6to4 (2002::/16) and Teredo (2001::/32) embed/tunnel an IPv4 and
    // are never legitimate fetch targets here — refuse outright.
    if (g0 === 0x2002) return true;
    if (g0 === 0x2001 && vals[1] === 0x0000) return true;
    if (g0 >= 0xfe80 && g0 <= 0xfebf) return true; // fe80::/10 link-local
    if (g0 >= 0xfc00 && g0 <= 0xfdff) return true; // fc00::/7 unique-local
    if (g0 >= 0xff00) return true; // ff00::/8 multicast
    if (g0 === 0x2001 && vals[1] === 0x0db8) return true; // 2001:db8::/32 documentation
    return false;
  }
  return false;
}

export async function fetchUrlRefusal(rawUrl: string): Promise<string | null> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return 'url must be a valid absolute URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'only http(s) URLs may be fetched';
  // Pass1 A07-M1: embedded credentials (http://user:pass@host/) are
  // sent by fetch and leak through redirects/logs — refuse outright.
  if (parsed.username || parsed.password) return 'URLs with embedded credentials may not be fetched';
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return 'url must have a host';
  // R2-P2-S08-M1: localhost names are loopback by definition — refuse
  // deterministically instead of depending on the resolver's answer.
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return `refusing to fetch ${host}: private/loopback/link-local addresses may not be fetched`;
  }
  // Pass1 A07-L4: the test-suffix allowance must never reopen SSRF on
  // a deployed host through an env typo — a Render deployment marker
  // disables it even when NODE_ENV says test.
  const deployed = process.env.RENDER === 'true' || Boolean(process.env.RENDER_EXTERNAL_URL);
  if (!deployed && process.env.NODE_ENV === 'test' && (host.endsWith('.test') || host.endsWith('.example'))) {
    return null;
  }
  if (net.isIP(host)) {
    return isPrivateOrReservedIp(host)
      ? `refusing to fetch ${host}: private/loopback/link-local addresses may not be fetched`
      : null;
  }
  let addrs: string[];
  try {
    // ERR-L3: race the DNS lookup against a short timeout — a hung
    // resolver used to stall the fetch (and the turn) indefinitely.
    // A timeout lands in the same 'could not resolve' refusal below.
    let dnsTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      addrs = (await Promise.race([
        dns.promises.lookup(host, { all: true }),
        new Promise<never>((_resolve, reject) => {
          dnsTimer = setTimeout(() => reject(new Error(`DNS lookup timed out for ${host}`)), 5000);
          dnsTimer.unref?.();
        }),
      ])).map((a) => a.address);
    } finally {
      if (dnsTimer !== undefined) clearTimeout(dnsTimer);
    }
  } catch {
    return `could not resolve ${host}`;
  }
  if (addrs.length === 0) return `could not resolve ${host}`;
  for (const a of addrs) {
    if (isPrivateOrReservedIp(a)) {
      // Pass1 A07-L4: do not disclose the resolved private IP.
      return `refusing to fetch ${host}: it resolves to a private/loopback address`;
    }
  }
  return null;
}

/** Thrown by fetchAllowlisted when the URL — or a redirect target —
 * fails the allowlist, or when the redirect chain is too long. Call
 * sites map this to a 400; any other error (network, timeout) is a
 * 500-class failure exactly as before. */
export class SsrfRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfRefusalError';
  }
}

export function isSsrfRefusal(err: unknown): err is SsrfRefusalError {
  return err instanceof SsrfRefusalError;
}

const MAX_REDIRECTS = 5;

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Fetch a public URL, following redirects ONLY to URLs that pass the
 * SSRF allowlist. Same call shape as fetch (plus an optional
 * `fetchImpl` for tests). Behaviour on redirect mirrors undici's
 * default policy: 301/302/303 downgrade to GET with no body, 307/308
 * keep method + body; a cross-origin hop drops Authorization and
 * Cookie headers. A redirect response with no Location, a non-redirect
 * status, or a refused/too-long chain ends the walk: refused targets
 * and chains over MAX_REDIRECTS throw SsrfRefusalError.
 */
export async function fetchAllowlisted(
  rawUrl: string,
  init?: RequestInit & { fetchImpl?: FetchImpl },
  maxRedirects: number = MAX_REDIRECTS,
): Promise<Response> {
  const { fetchImpl, ...fetchInit } = init ?? {};
  const doFetch: FetchImpl = fetchImpl ?? fetch;
  let current = rawUrl;
  let method = (fetchInit.method || 'GET').toUpperCase();
  const headers = new Headers(fetchInit.headers);
  let body = fetchInit.body;
  let hops = 0;
  for (;;) {
    const refusal = await fetchUrlRefusal(current);
    if (refusal) throw new SsrfRefusalError(refusal);
    const res = await doFetch(current, {
      ...fetchInit,
      method,
      headers,
      body,
      redirect: 'manual',
    });
    const status = res.status;
    if (status < 300 || status >= 400 || (status !== 301 && status !== 302 && status !== 303 && status !== 307 && status !== 308)) {
      return res;
    }
    const location = res.headers.get('location');
    if (!location) return res;
    if (hops >= maxRedirects) {
      throw new SsrfRefusalError(`refusing to fetch ${current}: too many redirects (over ${String(maxRedirects)})`);
    }
    hops += 1;
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new SsrfRefusalError(`refusing to follow redirect to invalid URL ${location}`);
    }
    // Pass1 A07-L5: a 307/308 keeps the body, but a stream/FormData
    // body cannot be replayed — following would throw or send an
    // empty body. Return the redirect response unfollowed instead.
    if ((status === 307 || status === 308) && body !== undefined && body !== null
      && typeof body !== 'string'
      && !(body instanceof URLSearchParams)
      && !(body instanceof ArrayBuffer)
      && !ArrayBuffer.isView(body as ArrayBufferView)
      && !(typeof Blob !== 'undefined' && body instanceof Blob)) {
      return res;
    }
    // 301/302/303 downgrade to GET with no body; 307/308 keep both.
    if (status === 301 || status === 302 || status === 303) {
      method = 'GET';
      body = undefined;
      // Pass1 A07-L5: the dropped body's headers must not ride along.
      headers.delete('content-length');
      headers.delete('content-type');
    }
    // A credentialed self-fetch must never leak its token to another
    // origin through a redirect (undici strips Authorization on
    // cross-origin followed redirects; manual following must too).
    // Pass1 A07-M1: strip every credential-shaped header, not just
    // Authorization/Cookie — x-nexus-pairing / x-api-key / *token* /
    // *auth* / *secret* / *key* all count.
    if (next.origin !== new URL(current).origin) {
      for (const name of [...headers.keys()]) {
        if (/authorization|cookie|pairing|api[-_]?key|token|auth|secret|credential/i.test(name)) {
          headers.delete(name);
        }
      }
    }
    current = next.toString();
  }
}
