// Server lock — per-install bearer token for /api/* (bug-hunt 2026-11-29).
//
// SERVER LOCK REMOVED (2026-12-05, user order "হ্যাঁ, তালা খুলে দাও"):
// the token is never initialised and requireServerAuth is unmounted —
// /api/*, /generated and /projects are public. This module stays for
// the pairing helpers (pairing ids, owner checks, cookies) and the
// pair endpoints, which still use checkServerAuthToken (it now always
// returns false — pairing via POST /api/auth/pair cannot succeed).
// The notes below describe the removed lock, kept as history.
//
// The bug: NO auth on any /api/* route + open CORS — anyone with the public
// Render URL could read the key pool (GET /api/secrets), run shell
// (POST /api/tools/bash), delete files, burn quota, and read .secrets.json.
// Only /v1 (the embedded router) was authenticated.
//
// The fix: every /api/* call (except /api/health and the GitHub OAuth
// callback, which cannot carry a header) must present the
// per-install token — as an `Authorization: Bearer <token>` header or as
// the `nexus_auth` cookie set by the one-time pairing step below.
//
// The token: env SERVER_AUTH_TOKEN when set (durable — survives redeploys),
// else a boot-generated token persisted in data/.server-auth-token (0600).
// A boot-generated token is printed ONCE in the server log at startup so
// the owner can copy it (Render dashboard -> Logs) and paste it once in the
// app's lock screen; the app then stores it in localStorage and the server
// sets the HttpOnly cookie, so later loads need no paste. NOTE: on Render
// free, data/ is wiped on redeploy, so a boot-generated token changes on
// redeploy and must be re-paired — set SERVER_AUTH_TOKEN in Render env vars
// for a token that never changes.
//
// Why a paste-once step instead of a cookie issued on first visit: a cookie
// handed to any visitor is no auth at all against a direct attacker (curl
// GET / and reuse the cookie). The demonstrated attack was a direct request,
// so only a secret the attacker does not have — the token — stops it. The
// cookie here is issued ONLY after presenting that token, so it is a
// bearer credential, not a free pass.
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';
import { isOwnerPairing } from './agent/pairingRegistry.ts';
import { normalizeRoutePath } from './agent/auditPass1Guards.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const TOKEN_FILE = path.join(DATA_DIR, '.server-auth-token');
export const SERVER_AUTH_COOKIE = 'nexus_auth';
export const SERVER_AUTH_REQUIRED_CODE = 'SERVER_AUTH_REQUIRED';

let serverAuthToken: string | null = null;

/** Minimum env-token length (R2-P2-S06-L8): the file path already
 * required >= 32 chars, but an env token of any length was accepted
 * — and the same value doubles as the GitHub-token encryption key
 * source (githubAuth.ts), where a short human-chosen token makes a
 * leaked ciphertext brute-forceable offline. */
export const MIN_SERVER_AUTH_TOKEN_LENGTH = 32;

/** True when this request arrived over https (directly, via the
 * single trusted proxy hop, or on a deployed host whose public URL
 * is https) — the Secure-cookie decision (R2-P2-S06-L8). Localhost
 * http stays non-Secure so local dev keeps working. */
export function requestIsHttps(req?: { headers: Record<string, string | string[] | undefined>; protocol?: string }): boolean {
  const proto = req?.protocol || '';
  if (proto === 'https') return true;
  const forwarded = req?.headers['x-forwarded-proto'];
  const forwardedVal = Array.isArray(forwarded) ? forwarded[0] || '' : forwarded || '';
  if (forwardedVal.split(',')[0].trim().toLowerCase() === 'https') return true;
  // R2-P3-S06-L1/L7: the public-URL env signals count too, not just
  // Render's — a non-Render https deployment sets APP_URL/SITE_URL/
  // PUBLIC_URL, and its cookies must be Secure (and clearable).
  return ['RENDER_EXTERNAL_URL', 'APP_URL', 'SITE_URL', 'PUBLIC_URL']
    .some((name) => (process.env[name] || '').trim().toLowerCase().startsWith('https://'));
}

/** R2-P3-S06-L1: deployed-host signal for the weak-token refusal —
 * same public-URL set as googleSignIn.isDeployedEnvironment
 * (duplicated here to keep auth.ts free of the Firebase import). */
function isDeployedHost(): boolean {
  if (Boolean((process.env.RENDER_EXTERNAL_URL || '').trim()) || process.env.NODE_ENV === 'production') return true;
  for (const name of ['APP_URL', 'SITE_URL', 'PUBLIC_URL'] as const) {
    const raw = (process.env[name] || '').trim();
    if (!raw) continue;
    let hostname = '';
    try {
      hostname = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase();
    } catch { /* unparseable — treated as deployed below */ }
    if (hostname === 'localhost' || hostname === '::1' || hostname.startsWith('127.') || hostname.endsWith('.local')) continue;
    return true;
  }
  return false;
}

/** Resolve the token (env wins, else the persisted file, else generate). */
export async function initServerAuth(): Promise<string> {
  if (serverAuthToken) return serverAuthToken;
  const env = (process.env.SERVER_AUTH_TOKEN || '').trim();
  if (env) {
    if (env.length < MIN_SERVER_AUTH_TOKEN_LENGTH) {
      // On a deployed host a weak token is refused outright; locally
      // it is warned about loudly (the lock is removed and local
      // test/dev fixtures use short values, but the encryption-key
      // derivation in githubAuth.ts refuses it everywhere).
      const deployed = isDeployedHost();
      if (deployed) {
        throw new Error('SERVER_AUTH_TOKEN is set but too short — it must be at least 32 characters. Set a long random value in the server env vars.');
      }
      console.error('[auth] SERVER_AUTH_TOKEN is set but shorter than 32 characters — set a long random value (at least 32 characters); a short token is brute-forceable and will not be used to derive encryption keys.');
    }
    serverAuthToken = env;
    return env;
  }
  let existing: string | null = null;
  try {
    existing = await fs.readFile(TOKEN_FILE, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Server auth token file exists but is unreadable — refusing to generate/overwrite a new token.');
    }
  }
  if (existing !== null) {
    const saved = existing.trim();
    if (saved.length >= 32) {
      serverAuthToken = saved;
      return saved;
    }
    // D15: a token file that exists but is too short/corrupt used to be
    // silently overwritten by the generated token below — the old value
    // vanished with no trace. Preserve it for inspection first.
    const backup = `${TOKEN_FILE}.corrupt-${String(Date.now())}`;
    await fs.rename(TOKEN_FILE, backup).catch((e: unknown) => { console.error('[auth] Could not preserve corrupt server auth token as ' + backup + ':', e); });
    console.error(`[auth] Server auth token file is corrupt (too short) — preserved as ${backup}; generating a new token. Clients must re-pair with the new token.`);
  }
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(TOKEN_FILE, generated + '\n', { encoding: 'utf-8', mode: 0o600 });
  } catch (err) {
    // The token still works for this boot (in memory), but it will change
    // on restart — say so loudly instead of failing silently.
    console.error('[auth] Could not persist the server auth token — it will change on restart:', err);
  }
  serverAuthToken = generated;
  return generated;
}

/** The in-memory server token once initServerAuth() has run (null before
 * boot). Server-side self-fetches (verify_live_preview, worker
 * screenshots of same-origin previews) authenticate with it — never
 * send it to any other host. */
export function getServerAuthToken(): string | null {
  return serverAuthToken;
}

/** True when the presented token matches (constant-time). */
export function checkServerAuthToken(presented: string): boolean {
  if (!serverAuthToken || !presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(serverAuthToken);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Parse the request's Cookie header. Accepts an express Request or a
 * raw http.IncomingMessage (the WS upgrade handlers pass the latter —
 * S18-H8 needs the pairing id at upgrade time, before any express
 * request exists). */
function parseCookies(req: { headers: { cookie?: string | string[] } }): Record<string, string> {
  const rawCookie = Array.isArray(req.headers.cookie) ? req.headers.cookie.join('; ') : req.headers.cookie || '';
  const out: Record<string, string> = {};
  for (const part of rawCookie.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    // R-LOW-3: an undecodable cookie value (bad % escape) used to throw
    // out of decodeURIComponent and 500 the request — treat it as absent
    // (401) instead.
    try {
      // A01-L4: first occurrence wins — a tossed duplicate cookie
      // later in the header must not override the real one.
      const name = part.slice(0, idx).trim();
      if (!(name in out)) out[name] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch { /* undecodable cookie — ignore it */ }
  }
  return out;
}

/** Paths under /api that must stay open: health, the pair endpoint itself,
 * and the GitHub OAuth callback. The callback stays open because a redirect
 * from github.com cannot carry an Authorization header — the one-time
 * `state` parameter protects that flow, and the token exchange itself
 * stays server-side. `/github/oauth/start` is deliberately NOT exempt:
 * it is a same-origin navigation from the paired UI, so the `nexus_auth`
 * cookie (SameSite=Strict, sent on same-site navigations) authenticates
 * it. Leaving it open let anyone with the public URL start the flow and
 * complete it with THEIR GitHub account, overwriting the stored token
 * with theirs and hijacking the site's GitHub connection. */
const AUTH_EXEMPT_PATHS = new Set([
  '/health',
  '/auth/pair',
  '/github/oauth/callback',
]);

/** Express middleware: require the per-install token on /api/*.
 * SERVER LOCK REMOVED (2026-12-05, user order): UNMOUNTED — server.ts
 * no longer mounts this anywhere. Kept for the pair endpoints'
 * checkServerAuthToken helper and for tests of the old behaviour; do
 * NOT re-mount without the user's explicit order. */
export function requireServerAuth(req: Request, res: Response, next: NextFunction): void {
  // A20-H1: NO blanket OPTIONS early-return here. The old code passed
  // every OPTIONS request straight through to next(), which let a
  // direct no-Origin OPTIONS request sail past auth and execute the
  // app.all() tool routes unauthenticated. Legitimate preflights carry
  // Origin and are already terminated by the CORS middleware in
  // server.ts (204 for allowed origins, 403 otherwise) before this
  // middleware ever runs — so nothing legitimate needs this bypass.
  if (AUTH_EXEMPT_PATHS.has(req.path)) { next(); return; }
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const cookie = parseCookies(req)[SERVER_AUTH_COOKIE] || '';
  if (checkServerAuthToken(bearer) || checkServerAuthToken(cookie)) { next(); return; }
  res.status(401).json({
    error: 'Server authentication is required — this middleware is unmounted since the server lock was removed (2026-12-05); do not re-mount it or resurrect the lock screen.',
    code: SERVER_AUTH_REQUIRED_CODE,
  });
}

/** Set the auth cookie (HttpOnly, SameSite=Strict, 1 year) after pairing.
 * Same-origin only: the UI and the API are served by this same server, so
 * the cookie also authenticates EventSource streams, which cannot send an
 * Authorization header. `Secure` is set on https requests/hosts only
 * (R2-P2-S06-L8): the site also runs over plain http on localhost
 * (Termux/dev), where a Secure cookie would never send. */
export function setServerAuthCookie(res: Response, req?: Request): void {
  res.cookie(SERVER_AUTH_COOKIE, serverAuthToken || '', {
    httpOnly: true,
    sameSite: 'strict',
    // R2-P2-S06-L8: Secure whenever the request/host is https (the
    // pairing cookie below is effectively an owner credential);
    // localhost http keeps working without it.
    secure: requestIsHttps(req),
    path: '/',
    maxAge: 365 * 24 * 60 * 60 * 1000,
  });
}

/** R2-P3-S06-L7: clear BOTH cookie variants. The cookie is set
 * Secure on https, but a clear served over plain http (or without
 * the forwarded-proto header) used to emit only a non-Secure
 * expired cookie, which browsers do not accept as overwriting the
 * existing Secure cookie — the unpaired/revoked id survived and
 * was presented again on the next https visit. Emitting the Secure
 * and non-Secure clears together covers whichever variant the
 * browser holds, on whichever scheme serves the clear. */
function clearCookieBothVariants(res: Response, name: string): void {
  res.clearCookie(name, { path: '/', secure: true });
  res.clearCookie(name, { path: '/', secure: false });
}

export function clearServerAuthCookie(res: Response, _req?: Request): void {
  clearCookieBothVariants(res, SERVER_AUTH_COOKIE);
}

// ---------------------------------------------------------------------------
// Per-pairing id (multi-user GitHub, Feature B).
//
// A pairing id identifies ONE paired browser so each person who pairs with
// the site gets their own GitHub token slot (see githubAuth.ts). It is
// minted ONLY at pair time (POST /api/auth/pair) — never lazily — and is
// a 128-bit random hex id stored in an HttpOnly cookie for 1 year.
// Browsers paired BEFORE this change have no pairing cookie and keep the
// legacy/default token path (pairingId null); Bearer-only API clients
// (the app) likewise use the legacy token — unless they present a pairing
// id in the x-nexus-pairing header (R4 S01 F8), which resolvePairingId
// accepts as equivalent to the cookie.
//
// SameSite=Lax, deliberately NOT Strict: the GitHub OAuth callback is a
// cross-site top-level navigation from github.com back to this server,
// and Strict cookies are NOT sent on such navigations — so a Strict
// pairing cookie would be absent at exactly the moment the exchanged
// token is stored, and the new browser's connect would land in the
// legacy slot (overwriting the owner's token). Lax cookies ARE sent on
// top-level GET navigations, so the callback carries the pairing id.
// The pairing id is a slot selector, not a credential: every GitHub
// route still requires the Strict auth cookie / Bearer token, so Lax
// adds no exploitable surface (a cross-site request cannot authenticate
// without the auth cookie, which stays Strict).
// ---------------------------------------------------------------------------
export const PAIRING_COOKIE = 'nexus_pair_id';
/** A01-L4: __Host- variant used on https (Secure, Path=/, no
 * Domain — a sibling subdomain cannot toss/fixate it). Plain name
 * remains the http/localhost + migration read. */
export const PAIRING_COOKIE_HOST = '__Host-nexus_pair_id';
const PAIRING_ID_RE = /^[0-9a-f]{32}$/;

/** SEC-H1 (Phase 2): the pairing gate for data access — "no pairing
 * cookie means no data access". Pure decision function (exported for
 * tests); the /api middleware in server.ts applies it. `url` is the
 * original URL, `pairingId` the resolved id (null = none presented),
 * `revoked` whether that id is revoked. Returns:
 * - 'allow': the request may proceed (exempt path, or a pairing id is
 *   present and not revoked);
 * - 'revoked': the pairing was revoked by the owner;
 * - 'pairing-required': no pairing id was presented at all — a revoked
 *   browser that drops its cookie must not pass as a legacy browser.
 * Exemptions: /api/auth/* (the pair flow itself), /api/health, and the
 * GitHub OAuth callback — a cross-site navigation that may arrive
 * without a pairing cookie, whose authorization is the single-use
 * pairing-bound state minted by /oauth/start (which IS gated). */
export type PairingGateDecision = 'allow' | 'revoked' | 'pairing-required';
export function pairingAccessDecision(url: string, pairingId: string | null, revoked: boolean): PairingGateDecision {
  // Pass2 B28-H1: judge the normalised path — Express routing is
  // case-insensitive/trailing-slash tolerant, so `/API/HEALTH/` and
  // `/api/github/oauth/callback/` reach the same handlers and must
  // get the same exemption verdict (and no other path may borrow it).
  const path = normalizeRoutePath(url);
  if (path === '/api/auth' || path.startsWith('/api/auth/') || path === '/api/health') return 'allow';
  if (revoked) return 'revoked';
  if (path === '/api/github/oauth/callback') return 'allow';
  if (pairingId === null) return 'pairing-required';
  return 'allow';
}

/** The request's pairing id, or null for legacy/default (no cookie or an
 * invalid value — never throw on a bad cookie). Accepts an express
 * Request or a raw http.IncomingMessage (S18-H8: the screencast WS
 * upgrade handler needs the pairing id before any express request
 * exists).
 * R4 S01 F8: Bearer-only clients (the Nexus app) have no cookie jar,
 * so they can never present the nexus_pair_id cookie — isOwnerRequest
 * was always false for them and every owner-only route 403'd. A Bearer
 * client may present its pairing id in the `x-nexus-pairing` header
 * instead (same 32-hex shape, same registry lookup). The id is a slot
 * selector, not a credential — every route still needs the server token
 * (Bearer header / auth cookie) — and an id is 128-bit random, so it
 * cannot be guessed; presenting an unknown id selects nothing and
 * presenting a revoked id is still refused by the revocation
 * middleware, exactly as with the cookie. The cookie wins when both
 * are present. A client learns its id from POST /api/auth/pair, which
 * now returns it alongside setting the cookie; the owner can then
 * adopt that pairing (first-pair-wins / adopt flow) to give the app
 * owner powers. */
export function resolvePairingId(req: { headers: { cookie?: string | string[]; 'x-nexus-pairing'?: string | string[]; [k: string]: string | string[] | undefined }; protocol?: string }): string | null {
  const cookies = parseCookies(req);
  // Pass2 B01-L2: on https the plain (non-__Host-) cookie is NOT
  // honoured — it has no Secure/host binding, so a sibling subdomain
  // or a plain-http response could toss/fixate it and shadow the
  // real pairing. Https browsers holding only the plain cookie get
  // a fresh pairing on next sign-in (documented migration cost).
  const raw = cookies[PAIRING_COOKIE_HOST]
    || (requestIsHttps(req as { headers: Record<string, string | string[] | undefined>; protocol?: string }) ? '' : cookies[PAIRING_COOKIE])
    || '';
  if (PAIRING_ID_RE.test(raw)) return raw;
  const header = req.headers['x-nexus-pairing'];
  const headerVal = Array.isArray(header) ? header[0] || '' : header || '';
  if (PAIRING_ID_RE.test(headerVal)) return headerVal;
  // Extension bridge: a paired extension has no cookie jar; it
  // presents its 128-bit pairing id as the Bearer token issued at
  // pair time (extensionToken). Registry/revocation checks still
  // apply downstream, exactly as for the header form.
  const auth = req.headers.authorization;
  const authVal = Array.isArray(auth) ? auth[0] || '' : auth || '';
  const bearer = authVal.startsWith('Bearer ') ? authVal.slice(7).trim() : '';
  const ext = bearer.startsWith('ext_') ? bearer.slice(4) : '';
  return PAIRING_ID_RE.test(ext) ? ext : null;
}

/** R3 S01 C-1/M-6 — the owner test for owner-only gates. True ONLY
 * when the request carries a pairing id recorded server-side as an
 * owner pairing (first-pair-wins at registration, plus adoptions —
 * see pairingRegistry.ts). A request with no pairing cookie is NEVER
 * the owner: cookie-absence used to read as the "legacy owner", so
 * any paired caller became the owner by dropping the cookie and
 * bypassed every owner-only gate and revocation itself. Bearer-only
 * / no-cookie callers are unprivileged for owner-only routes — the
 * intended path for a cookie-less browser is the pair flow
 * (POST /api/auth/pair), which mints a pairing id and registers it.
 * Accepts an express Request or a raw http.IncomingMessage. */
export function isOwnerRequest(req: { headers: { cookie?: string | string[] } }): boolean {
  const id = resolvePairingId(req);
  return id !== null && isOwnerPairing(id);
}

/** Mint a pairing id and set the cookie. When the request already carries
 * a valid pairing id (re-pairing the same browser), keep it — re-pairing
 * must not silently move the browser to a fresh GitHub slot. Returns the
 * pairing id in use. R2-P2-S07-M2: `forceNew` mints a fresh id even when
 * the request carries one — clearing the cookie first does NOT do this
 * (resolvePairingId still reads the revoked id off the request, so the
 * old clear-then-set sequence re-issued the revoked id itself). Callers
 * pass forceNew when the presented id is revoked. */
export function setPairingIdCookie(req: Request, res: Response, opts?: { forceNew?: boolean }): string {
  const existing = opts?.forceNew ? null : resolvePairingId(req);
  const id = existing || crypto.randomBytes(16).toString('hex');
  // Pass2 B01-L2: setting the __Host- cookie also clears any plain
  // cookie so the tossable name cannot linger in the jar.
  if (requestIsHttps(req)) clearCookieBothVariants(res, PAIRING_COOKIE);
  res.cookie(requestIsHttps(req) ? PAIRING_COOKIE_HOST : PAIRING_COOKIE, id, {
    httpOnly: true,
    sameSite: 'lax',
    // R2-P2-S06-L8: on an owner pairing this cookie is effectively
    // an owner credential — it must not travel over plain http when
    // the site is served over https.
    secure: requestIsHttps(req),
    path: '/',
    maxAge: 365 * 24 * 60 * 60 * 1000,
  });
  return id;
}

export function clearPairingIdCookie(res: Response, _req?: Request): void {
  // R2-P3-S06-L7: both variants (see clearCookieBothVariants).
  clearCookieBothVariants(res, PAIRING_COOKIE);
  clearCookieBothVariants(res, PAIRING_COOKIE_HOST);
}
