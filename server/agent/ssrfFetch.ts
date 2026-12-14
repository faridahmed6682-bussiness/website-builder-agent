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
// URL. Cross-origin redirects also drop credential headers (undici
// does this for followed redirects; manual following must do it
// explicitly) so a credentialed self-fetch can never leak its token
// to the redirect target.
//
// Pass1 A17-M2 (DNS-rebinding TOCTOU): the hostname used to be
// resolved at check time and re-resolved at fetch time, so a
// rebinding name could pass the check with a public answer and
// fetch with a private one. fetchAllowlisted now pins the checked
// addresses: when the undici package is importable it builds an
// Agent whose connect lookup answers ONLY with an address that
// passed isPrivateOrReservedIp (Host header and TLS SNI still use
// the hostname, so virtual hosting and certificates work as
// normal). undici is a DIRECT dependency (B25-M1/B30-M4: it used to
// arrive only transitively via the context7 MCP package, so removing
// that MCP would have silently disabled DNS pinning). The import
// stays lazy+guarded, but a load failure now logs loudly instead of
// degrading silently. Tests that inject
// fetchImpl skip pinning (their stub owns resolution).
//
// This is a leaf module (node:dns / node:net only, plus the lazy
// undici import): both server.ts and server/agent/geminiService.ts
// import it. They could not share the functions before because
// server.ts imports geminiService.ts.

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
    if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 deprecated 6to4 relay anycast
    if (a === 192 && b === 175 && c === 48) return true; // 192.175.48.0/24 direct-delegation AS112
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
    const g1 = vals[1] as number;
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
    if (g0 === 0x0064 && g1 === 0xff9b && vals.slice(2, 6).every((v) => v === 0)) {
      return isPrivateOrReservedIp(ipv4FromGroups(vals[6] as number, vals[7] as number));
    }
    // Pass1 A17-L1: local-use NAT64 (64:ff9b:1::/48) — the embedded
    // IPv4 position varies by deployment, so refuse the whole /48.
    if (g0 === 0x0064 && g1 === 0xff9b && vals[2] === 0x0001) return true;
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
    // Pass1 A17-L1: fec0::/10 site-local (deprecated, still routed
    // as internal on some networks).
    if (g0 >= 0xfec0 && g0 <= 0xfeff) return true;
    if (g0 >= 0xfc00 && g0 <= 0xfdff) return true; // fc00::/7 unique-local
    if (g0 >= 0xff00) return true; // ff00::/8 multicast
    if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentation
    // Pass1 A17-L1: tunneling/transition ranges are never legitimate
    // fetch targets and embed an IPv4 the check would otherwise
    // never judge — Teredo (2001::/32), 6to4 (2002::/16), the
    // discard prefix (100::/64) and benchmarking (2001:2::/48).
    if (g0 === 0x2001 && g1 === 0x0000) return true; // Teredo
    if (g0 === 0x2002) return true; // 6to4
    if (g0 === 0x0100 && g1 === 0 && vals[2] === 0 && vals[3] === 0) return true; // discard
    if (g0 === 0x2001 && g1 === 0x0002 && vals[2] === 0) return true; // benchmarking
    // B17-L1: IPv6 is an allowlist, not a denylist — only global
    // unicast 2000::/3 may pass (mapped/NAT64/SIIT forms above were
    // already judged by their embedded IPv4). This refuses ORCHID,
    // documentation 3fff::/20, SRv6 5f00::/16, unallocated space, etc.
    if (g0 < 0x2000 || g0 >= 0x4000) return true;
    if (g0 === 0x2001 && g1 >= 0x0010 && g1 <= 0x002f) return true; // ORCHID/ORCHIDv2 2001:10::/28+2001:20::/28
    if (g0 === 0x2001 && (g1 === 0x0001 || g1 === 0x0003 || g1 === 0x0004 || g1 === 0x0005)) return true; // PCP/AMT/AS112/EID special registries
    if (g0 === 0x3fff) return true; // documentation (inside 2000::/3 spelling range check above keeps it explicit)
    if (g0 === 0x2620 && g1 === 0x004f) return true; // direct-delegation AS112
    return false;
  }
  // Pass1 A17-L1: not an IP at all — fail closed. Callers pass DNS
  // answers or IP literals; anything else is a bug or an attack,
  // never a public target to wave through.
  return true;
}

export interface FetchUrlRefusalOptions {
  /** Caller abort signal (Pass1 A17-M4): the DNS phase observes it
   * instead of always burning its own 5 s race after the caller's
   * timeout already fired. */
  signal?: AbortSignal;
  /** Pass1 A17-L4: when set, only these ports may be fetched
   * (model/visitor fetch paths pass [80, 443]; operator-configured
   * provider legs and owner-only tools leave it unset). The
   * scheme's default port counts as that port. */
  allowedPorts?: number[];
}

interface CheckedUrl {
  refusal: string | null;
  /** Addresses that passed the check (empty for IP literals and
   * the test-env bypass) — fetchAllowlisted pins the connection
   * to one of these (Pass1 A17-M2). */
  addrs: string[];
  parsed: URL | null;
}

async function checkFetchUrl(rawUrl: string, opts: FetchUrlRefusalOptions = {}): Promise<CheckedUrl> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { refusal: 'url must be a valid absolute URL', addrs: [], parsed: null };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { refusal: 'only http(s) URLs may be fetched', addrs: [], parsed };
  }
  // Pass1 A07-M1: embedded credentials (http://user:pass@host/) are
  // sent by fetch and leak through redirects/logs — refuse outright.
  if (parsed.username || parsed.password) {
    return { refusal: 'URLs with embedded credentials may not be fetched', addrs: [], parsed };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return { refusal: 'url must have a host', addrs: [], parsed };
  if (opts.allowedPorts && opts.allowedPorts.length > 0) {
    const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
    if (!opts.allowedPorts.includes(port)) {
      return {
        refusal: `refusing to fetch ${host}:${String(port)}: only ports ${opts.allowedPorts.join('/')} may be fetched here`,
        addrs: [],
        parsed,
      };
    }
  }
  // R2-P2-S08-M1: localhost names are loopback by definition — refuse
  // deterministically instead of depending on the resolver's answer.
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return {
      refusal: `refusing to fetch ${host}: private/loopback/link-local addresses may not be fetched`,
      addrs: [],
      parsed,
    };
  }
  // Pass1 A07-L4: the test-suffix allowance must never reopen SSRF on
  // a deployed host through an env typo — a Render deployment marker
  // disables it even when NODE_ENV says test.
  const deployed = process.env.RENDER === 'true' || Boolean(process.env.RENDER_EXTERNAL_URL);
  if (!deployed && process.env.NODE_ENV === 'test' && (host.endsWith('.test') || host.endsWith('.example'))) {
    return { refusal: null, addrs: [], parsed };
  }
  if (net.isIP(host)) {
    // Pass3 C17-L1: benchmarking 198.18.0.0/15 stays allowed as a
    // DNS ANSWER (fake-IP resolvers) but never as a literal target
    // the caller named directly.
    if (/^198\.(?:18|19)\./.test(host)) {
      return {
        refusal: `refusing to fetch ${host}: private/loopback/link-local addresses may not be fetched`,
        addrs: [],
        parsed,
      };
    }
    return {
      refusal: isPrivateOrReservedIp(host)
        ? `refusing to fetch ${host}: private/loopback/link-local addresses may not be fetched`
        : null,
      addrs: [],
      parsed,
    };
  }
  let addrs: string[];
  // ERR-L3: race the DNS lookup against a short timeout — a hung
  // resolver used to stall the fetch (and the turn) indefinitely.
  // A timeout lands in the same 'could not resolve' refusal below.
  // Pass1 A17-M4/L5: the race also observes the caller's signal,
  // and the timer/listener are cleared the moment it settles.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    addrs = (await Promise.race([
      dns.promises.lookup(host, { all: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`DNS lookup timed out for ${host}`)), 5000);
        if (opts.signal) {
          if (opts.signal.aborted) {
            reject(new Error('fetch aborted by caller'));
          } else {
            onAbort = () => reject(new Error('fetch aborted by caller'));
            opts.signal.addEventListener('abort', onAbort, { once: true });
          }
        }
      }),
    ])).map((a) => a.address);
  } catch {
    if (opts.signal?.aborted) return { refusal: 'fetch aborted by caller', addrs: [], parsed };
    return { refusal: `could not resolve ${host}`, addrs: [], parsed };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort && opts.signal) opts.signal.removeEventListener('abort', onAbort);
  }
  if (addrs.length === 0) return { refusal: `could not resolve ${host}`, addrs: [], parsed };
  for (const a of addrs) {
    if (isPrivateOrReservedIp(a)) {
      // Pass1 A07-L4: do not disclose the resolved private IP.
      return {
        refusal: `refusing to fetch ${host}: it resolves to a private/loopback address`,
        addrs: [],
        parsed,
      };
    }
  }
  return { refusal: null, addrs, parsed };
}

export async function fetchUrlRefusal(
  rawUrl: string,
  opts: FetchUrlRefusalOptions = {},
): Promise<string | null> {
  return (await checkFetchUrl(rawUrl, opts)).refusal;
}

/** Strip embedded credentials from a URL string (Pass1 A17-H1/M3):
 * `https://user:pass@host/…` must never be forwarded to a third
 * party (the Jina reader proxy) or followed from a redirect
 * Location. Unparseable input is returned unchanged — the refusal
 * check owns that error. */
export function stripUrlCredentials(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (!u.username && !u.password) return rawUrl;
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return rawUrl;
  }
}

/** Build the Jina reader-proxy URL for a target, or the refusal
 * that forbids it (Pass1 A17-H1). The TARGET is checked against
 * the SSRF allowlist before it is handed to r.jina.ai — the old
 * code checked only the proxy URL, so a private/metadata target
 * was fetched by the proxy and its content returned, and embedded
 * credentials / signed query strings were sent to the third party
 * verbatim. Credentials are stripped; the caller must refuse (not
 * fall through to a direct fetch) when this returns a refusal for
 * a private target. */
/** B17-L2: URL safe for errors/logs/model results — credentials
 * removed and credential-shaped query values redacted. */
// Pass3 C17-M1/L2: ONE credential-shaped query-param test shared
// by the Jina strip and log redaction — the old lists missed
// code/hash/hmac/jwt/bearer/private/oauth_verifier/otp, so OAuth
// ?code= and HMAC-signed links leaked to the proxy and into logs.
const CREDENTIAL_QUERY_PARAM_RE = /token|secret|password|passwd|api[-_]?key|auth|credential|signature|sig|session|expires|key|code|hash|hmac|jwt|bearer|private|verifier|otp/i;

export function redactUrlForLog(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.username = '';
    u.password = '';
    for (const k of [...u.searchParams.keys()]) {
      if (CREDENTIAL_QUERY_PARAM_RE.test(k)) {
        u.searchParams.set(k, 'REDACTED');
      }
    }
    return u.toString();
  } catch {
    return String(rawUrl).replace(/([?&][^=&#]*(?:token|secret|password|api[-_]?key|auth|signature|code|hash|hmac|jwt|bearer|private|verifier|otp)[^=&#]*=)[^&#]*/gi, '$1REDACTED');
  }
}

export async function jinaReaderUrl(
  targetUrl: string,
  opts: FetchUrlRefusalOptions = {},
): Promise<{ url: string } | { refusal: string }> {
  const refusal = await fetchUrlRefusal(targetUrl, { allowedPorts: [80, 443], ...opts });
  if (refusal) return { refusal };
  // B17-M1: never forward credential-shaped query params (signed /
  // tokenised URLs) to the third-party proxy. Residual, documented:
  // the proxy resolves and follows redirects on ITS network, which
  // this server cannot pin or re-validate; callers should fetch
  // directly first and use Jina only as a fallback.
  let clean = stripUrlCredentials(targetUrl);
  try {
    const u = new URL(clean);
    // Pass3 C17-M1: when ANY credential-shaped param is present the
    // URL is a signed/credentialed link — strip the WHOLE query
    // before it reaches the third-party proxy, not just the params
    // the list happens to name.
    if ([...u.searchParams.keys()].some((k) => CREDENTIAL_QUERY_PARAM_RE.test(k))) {
      u.search = '';
      clean = u.toString();
    }
  } catch { /* refusal check above owns parse errors */ }
  return { url: `https://r.jina.ai/${clean}` };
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

/** Headers that carry credentials and must never cross an origin
 * boundary or an https→http downgrade on a redirect (Pass1
 * A17-M3: the old code stripped only Authorization/Cookie, so a
 * caller-supplied X-Api-Key survived a redirect to another origin
 * or to plain http). */
const CREDENTIAL_HEADERS = [
  'authorization', 'cookie', 'proxy-authorization',
  'x-api-key', 'api-key', 'apikey', 'x-apikey',
  'x-auth-token', 'auth-token', 'x-access-token',
  'x-nexus-pairing', 'x-amz-security-token', 'x-goog-api-key',
];

/** Minimal shape of the undici Agent we use for DNS pinning. */
interface PinnedAgent {
  close?: () => Promise<void>;
}
type UndiciModule = {
  Agent: new (opts: {
    connect: {
      lookup: (
        hostname: string,
        options: { all?: boolean; family?: number },
        callback: (
          err: Error | null,
          address?: string | Array<{ address: string; family: number }>,
          family?: number,
        ) => void,
      ) => void;
    };
  }) => PinnedAgent;
};

let undiciModulePromise: Promise<UndiciModule | null> | null = null;
function loadUndici(): Promise<UndiciModule | null> {
  if (!undiciModulePromise) {
    // Literal dynamic import, guarded: undici is a direct
    // dependency (package.json), so a load failure means a broken
    // install — log it loudly; the fetch falls back to the platform
    // resolver rather than failing every request.
    undiciModulePromise = import('undici')
      .then((mod: unknown) => {
        const m = mod as Partial<UndiciModule>;
        return typeof m.Agent === 'function' ? (m as UndiciModule) : null;
      })
      .catch((err: unknown) => {
        // B17-L5: pinning silently disabling reopens the rebinding TOCTOU — say so loudly.
        console.error('[ssrf] undici failed to load — DNS pinning DISABLED, rebinding TOCTOU residual applies, check the install:', err instanceof Error ? err.message : String(err));
        return null;
      });
  }
  return undiciModulePromise;
}

/** One pinned Agent per (host, address-set), reused across fetches
 * so connection pooling still works; capped, oldest evicted. */
const pinnedAgents = new Map<string, PinnedAgent>();
const PINNED_AGENTS_MAX = 64;

async function pinnedDispatcher(host: string, addrs: string[]): Promise<PinnedAgent | null> {
  if (addrs.length === 0) return null;
  const key = `${host}|${addrs.join(',')}`;
  const existing = pinnedAgents.get(key);
  if (existing) return existing;
  const undici = await loadUndici();
  if (!undici) return null;
  const pinned = addrs.map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 }));
  const agent = new undici.Agent({
    connect: {
      // Answer ONLY with addresses that passed the SSRF check —
      // a rebinding resolver gets no second chance at fetch time.
      lookup: (_hostname, options, callback) => {
        const wanted = options.family
          ? pinned.filter((p) => p.family === options.family)
          : pinned;
        // B17-L5: wrong-family fallback could connect somewhere the
        // caller did not ask for — fail instead.
        if (options.family && wanted.length === 0) {
          callback(new Error('no pinned address for requested family'));
          return;
        }
        const usable = wanted;
        if (options.all) {
          callback(null, usable);
        } else {
          const first = usable[0] as { address: string; family: number };
          callback(null, first.address, first.family);
        }
      },
    },
  });
  while (pinnedAgents.size >= PINNED_AGENTS_MAX) {
    const oldest = pinnedAgents.keys().next().value;
    if (oldest === undefined) break;
    const evicted = pinnedAgents.get(oldest);
    pinnedAgents.delete(oldest);
    // B17-L5: closing immediately can kill an in-flight request on
    // the evicted agent; defer the close.
    if (evicted?.close) {
      const t = setTimeout(() => { void evicted.close?.().catch(() => undefined); }, 30_000);
      (t as { unref?: () => void }).unref?.();
    }
  }
  pinnedAgents.set(key, agent);
  return agent;
}

/**
 * Fetch a public URL, following redirects ONLY to URLs that pass the
 * SSRF allowlist. Same call shape as fetch (plus an optional
 * `fetchImpl` for tests and `allowedPorts` for model/visitor
 * paths). Behaviour on redirect mirrors undici's default policy:
 * 301/302/303 downgrade to GET with no body, 307/308 keep method +
 * body; a cross-origin hop (or https→http downgrade) drops every
 * credential header, and a downgrade of a credentialed request is
 * refused outright. A redirect response with no Location, a
 * non-redirect status, or a refused/too-long chain ends the walk:
 * refused targets and chains over MAX_REDIRECTS throw
 * SsrfRefusalError.
 */
export async function fetchAllowlisted(
  rawUrl: string,
  init?: RequestInit & { fetchImpl?: FetchImpl; allowedPorts?: number[] },
  maxRedirects: number = MAX_REDIRECTS,
): Promise<Response> {
  const { fetchImpl, allowedPorts, ...fetchInit } = init ?? {};
  const doFetch: FetchImpl = fetchImpl ?? fetch;
  const signal = fetchInit.signal ?? undefined;
  let current = rawUrl;
  let method = (fetchInit.method || 'GET').toUpperCase();
  const headers = new Headers(fetchInit.headers);
  let body = fetchInit.body;
  let hops = 0;
  for (;;) {
    if (signal?.aborted) throw signal.reason ?? new Error('fetch aborted by caller');
    const checked = await checkFetchUrl(current, { signal, allowedPorts });
    if (checked.refusal) {
      if (signal?.aborted) throw signal.reason ?? new Error('fetch aborted by caller');
      throw new SsrfRefusalError(checked.refusal);
    }
    // Pass1 A17-M2: pin the connection to a checked address (real
    // fetch only — an injected fetchImpl owns its own resolution).
    let dispatcher: PinnedAgent | null = null;
    if (!fetchImpl && checked.parsed) {
      const host = checked.parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      dispatcher = await pinnedDispatcher(host, checked.addrs);
      // Pass3 C17-L6: pinning unavailable (undici load failure) on a
      // deployed host must fail CLOSED for hostname fetches — the
      // unpinned fallback reopens the rebinding TOCTOU. IP literals
      // have no addrs and nothing to rebind.
      const deployed = process.env.RENDER === 'true' || Boolean(process.env.RENDER_EXTERNAL_URL)
        || process.env.NODE_ENV === 'production';
      if (!dispatcher && checked.addrs.length > 0 && deployed) {
        throw new SsrfRefusalError('refusing to fetch: DNS pinning is unavailable on this deployment (undici failed to load)');
      }
    }
    const res = await doFetch(current, {
      ...fetchInit,
      method,
      headers,
      body,
      redirect: 'manual',
      ...(dispatcher ? { dispatcher } as Record<string, unknown> : {}),
    } as RequestInit);
    const status = res.status;
    if (status < 300 || status >= 400 || (status !== 301 && status !== 302 && status !== 303 && status !== 307 && status !== 308)) {
      return res;
    }
    const location = res.headers.get('location');
    if (!location) return res;
    // Pass1 A17-L5: release the redirect body instead of leaving
    // the socket to drain on its own.
    void res.body?.cancel().catch(() => undefined);
    if (hops >= maxRedirects) {
      throw new SsrfRefusalError(`refusing to fetch ${redactUrlForLog(current)}: too many redirects (over ${String(maxRedirects)})`);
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
    // Pass1 A17-M3: credentials embedded in the Location are never
    // followed.
    next.username = '';
    next.password = '';
    const currentUrl = new URL(current);
    const crossOrigin = next.origin !== currentUrl.origin;
    const downgrade = currentUrl.protocol === 'https:' && next.protocol === 'http:';
    // B17-M3: a downgrade must not carry a body or ANY header beyond
    // a small safe set in plaintext (custom X-…-Auth headers are not
    // in CREDENTIAL_HEADERS). Cross-origin 307/308 must not re-POST
    // the body to a different origin.
    const SAFE_REDIRECT_HEADERS = new Set(['accept', 'accept-language', 'user-agent', 'content-type', 'content-length']);
    const hasBody = body !== undefined && body !== null && body !== '';
    if (downgrade && (hasBody || [...headers.keys()].some((h) => !SAFE_REDIRECT_HEADERS.has(h.toLowerCase())))) {
      throw new SsrfRefusalError(
        `refusing to follow redirect from ${currentUrl.origin} to plain http with a body or non-allowlisted headers attached`,
      );
    }
    if (crossOrigin && (status === 307 || status === 308) && hasBody) {
      throw new SsrfRefusalError(
        `refusing to re-send request body across origins on ${String(status)} redirect to ${next.origin}`,
      );
    }
    if (crossOrigin || downgrade) {
      for (const h of CREDENTIAL_HEADERS) headers.delete(h);
    }
    // Pass3 C17-L5: cross-origin hops keep ONLY the safe header
    // allowlist — a non-credential-named custom header can still
    // carry a secret to the redirect target.
    if (crossOrigin) {
      for (const name of [...headers.keys()]) {
        if (!SAFE_REDIRECT_HEADERS.has(name.toLowerCase())) headers.delete(name);
      }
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
