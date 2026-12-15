// FCM push sender (website server side of the Android app's push).
//
// App contract (PushTokenRegistrar.kt / PushService.kt in the app repo):
//   - The app writes its FCM registration token to Firestore
//     `nexus_users/{uid}/devices/{sha256(token)}` with fields
//     { token, ownerUid, platform, deviceModel, androidSdk, appVersion,
//       updatedAtMs } while signed in.
//   - The sender reads that collection and sends a DATA payload (never a
//     notification payload — background notification pushes lose the
//     bg_chat_id deep link) via FCM HTTP v1, high priority for
//     needs_input so it breaks Doze. Data keys: title, body, type,
//     chat_id, job_id, needs_input ("true"/"false").
//
// This module is that sender, plus an HTTP registration endpoint for
// clients that cannot write Firestore directly (same document shape, so
// both paths converge on one doc per device):
//   GET    /api/push/status    { configured } — boolean only, no secrets
//   POST   /api/push/register  Bearer Firebase ID token; body { token, ... }
//   DELETE /api/push/register  Bearer Firebase ID token; body { token }
//   POST   /api/push/send      Bearer Firebase ID token; sends ONLY to the
//                              caller's own devices (self test / own alert).
//                              Server code sending agent events calls
//                              sendPushToUser(uid, ...) directly.
//
// Credential: FIREBASE_SERVICE_ACCOUNT_JSON server env ONLY (the same
// service account the rest of the server uses). It is never logged,
// never returned, and never accepted from a request. When the env var
// is absent/invalid every operation fails honestly with
// FCM_NOT_CONFIGURED (routes answer 503) instead of pretending to send.
//
// Transport: OAuth2 access token minted from a service-account JWT
// signed with node:crypto (RS256) — no extra dependency — then plain
// HTTPS: FCM HTTP v1 for sends, Firestore REST for the device docs
// (Admin SDK init in durableMemory additionally requires
// AGENT_FIRESTORE_UID; the sender must work with the service account
// alone, and REST keeps this module self-contained and testable).
import crypto from 'node:crypto';
import type { Express, Request, Response as ExpressResponse } from 'express';

/** Global fetch Response (express's Response shadows the name). */
type FetchResponse = Awaited<ReturnType<typeof fetch>>;
import { verifyFirebaseIdToken } from './googleSignIn.ts';

// ---------------------------------------------------------------------------
// Service account (env only)
// ---------------------------------------------------------------------------

export interface FcmServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DATASTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FETCH_TIMEOUT_MS = 10_000;
const MAX_DEVICES_PER_USER = 20;

export class FcmNotConfiguredError extends Error {
  readonly code = 'FCM_NOT_CONFIGURED';
  constructor() {
    super('Push is not configured on the server (FIREBASE_SERVICE_ACCOUNT_JSON is not set).');
    this.name = 'FcmNotConfiguredError';
  }
}

/** Parse + validate the service-account JSON. Null when absent/invalid.
 * Never logs any part of the credential. */
export function parseServiceAccount(raw: string | undefined): FcmServiceAccount | null {
  const json = (raw || '').trim();
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const projectId = typeof rec.project_id === 'string' ? rec.project_id.trim() : '';
    const clientEmail = typeof rec.client_email === 'string' ? rec.client_email.trim() : '';
    // Env vars often carry the PEM with literal \n escapes.
    const privateKey = typeof rec.private_key === 'string'
      ? rec.private_key.replace(/\\n/g, '\n').trim()
      : '';
    if (!/^[a-z0-9][a-z0-9-]{4,62}$/.test(projectId)) return null;
    if (!/^[^@\s]+@[^@\s]+\.iam\.gserviceaccount\.com$/.test(clientEmail)) return null;
    if (!privateKey.includes('-----BEGIN PRIVATE KEY-----')) return null;
    return { projectId, clientEmail, privateKey };
  } catch {
    return null;
  }
}

function serviceAccountFromEnv(): FcmServiceAccount | null {
  return parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
}

/** True when a usable service account is present in the server env. */
export function isFcmConfigured(): boolean {
  return serviceAccountFromEnv() !== null;
}

function requireServiceAccount(deps: FcmDeps): FcmServiceAccount {
  const sa = deps.serviceAccount !== undefined ? deps.serviceAccount : serviceAccountFromEnv();
  if (!sa) throw new FcmNotConfiguredError();
  return sa;
}

// ---------------------------------------------------------------------------
// OAuth2: service-account JWT (RS256 via node:crypto) -> access token
// ---------------------------------------------------------------------------

function base64Url(data: string | Buffer): string {
  return Buffer.from(data).toString('base64url');
}

/** Build the signed JWT assertion for the OAuth2 token exchange. */
export function buildServiceAccountJwt(
  sa: FcmServiceAccount,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64Url(JSON.stringify({
    iss: sa.clientEmail,
    scope: `${FCM_SCOPE} ${DATASTORE_SCOPE}`,
    aud: OAUTH_TOKEN_URL,
    iat: nowSec,
    exp: nowSec + 3600,
  }));
  const signingInput = `${header}.${claims}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), sa.privateKey);
  return `${signingInput}.${base64Url(signature)}`;
}

type FetchFn = typeof fetch;

export interface FcmDeps {
  fetchFn?: FetchFn;
  /** Test seam: explicit account (null = not configured). Production
   * leaves this undefined and the env var is read on every call. */
  serviceAccount?: FcmServiceAccount | null;
  verifyIdToken?: (idToken: string) => Promise<{ uid: string }>;
  nowMs?: () => number;
}

let tokenCache: { key: string; accessToken: string; expiresAtMs: number } | null = null;
/** Test seam: drop the cached OAuth access token. */
export function clearFcmTokenCacheForTests(): void {
  tokenCache = null;
}

async function getAccessToken(sa: FcmServiceAccount, deps: FcmDeps): Promise<string> {
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const cacheKey = `${sa.clientEmail}|${sa.projectId}`;
  if (tokenCache && tokenCache.key === cacheKey && tokenCache.expiresAtMs > nowMs + 60_000) {
    return tokenCache.accessToken;
  }
  const fetchFn = deps.fetchFn ?? fetch;
  const res = await fetchFn(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: buildServiceAccountJwt(sa, Math.floor(nowMs / 1000)),
    }).toString(),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`FCM auth failed (HTTP ${res.status}).`);
  const body = (await res.json().catch(() => null)) as
    | { access_token?: unknown; expires_in?: unknown }
    | null;
  if (!body || typeof body.access_token !== 'string' || !body.access_token) {
    throw new Error('FCM auth failed (no access token in response).');
  }
  const expiresInSec = typeof body.expires_in === 'number' ? body.expires_in : 3600;
  tokenCache = {
    key: cacheKey,
    accessToken: body.access_token,
    expiresAtMs: nowMs + expiresInSec * 1000,
  };
  return body.access_token;
}

// ---------------------------------------------------------------------------
// Device-token store — Firestore REST, app-identical document shape
// ---------------------------------------------------------------------------

/** SHA-256 hex of the token; the device doc id (matches the app). */
export function pushTokenHash(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function isValidPushToken(token: unknown): token is string {
  return typeof token === 'string'
    && token.length >= 20
    && token.length <= 4096
    && !/\s/.test(token);
}

function devicesUrl(sa: FcmServiceAccount, uid: string): string {
  return `https://firestore.googleapis.com/v1/projects/${sa.projectId}`
    + `/databases/(default)/documents/nexus_users/${encodeURIComponent(uid)}/devices`;
}

async function authedFetch(
  sa: FcmServiceAccount,
  deps: FcmDeps,
  url: string,
  init: RequestInit,
): Promise<FetchResponse> {
  const accessToken = await getAccessToken(sa, deps);
  const fetchFn = deps.fetchFn ?? fetch;
  return fetchFn(url, {
    ...init,
    headers: {
      ...(init.headers as Record<string, string> | undefined),
      Authorization: `Bearer ${accessToken}`,
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}

export interface DeviceMeta {
  platform?: string;
  deviceModel?: string;
  androidSdk?: number;
  appVersion?: string;
}

function cleanMetaString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** Upsert `nexus_users/{uid}/devices/{sha256(token)}` — the exact doc
 * the app writes itself, so endpoint-registered and app-registered
 * devices are indistinguishable to the sender. */
export async function registerDeviceToken(
  uid: string,
  token: string,
  meta: DeviceMeta = {},
  deps: FcmDeps = {},
): Promise<{ deviceId: string }> {
  if (!UID_RE.test(uid)) throw new Error('Invalid user id.');
  if (!isValidPushToken(token)) throw new Error('Invalid push token.');
  const sa = requireServiceAccount(deps);
  const deviceId = pushTokenHash(token);
  const fields: Record<string, unknown> = {
    token: { stringValue: token },
    ownerUid: { stringValue: uid },
    platform: { stringValue: cleanMetaString(meta.platform, 32) || 'android' },
    deviceModel: { stringValue: cleanMetaString(meta.deviceModel, 128) },
    appVersion: { stringValue: cleanMetaString(meta.appVersion, 64) },
    updatedAtMs: { integerValue: String(deps.nowMs ? deps.nowMs() : Date.now()) },
  };
  if (typeof meta.androidSdk === 'number' && Number.isFinite(meta.androidSdk)) {
    fields.androidSdk = { integerValue: String(Math.trunc(meta.androidSdk)) };
  }
  const mask = Object.keys(fields)
    .map((f) => `updateMask.fieldPaths=${encodeURIComponent(f)}`)
    .join('&');
  const res = await authedFetch(sa, deps, `${devicesUrl(sa, uid)}/${deviceId}?${mask}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`Push token registration failed (HTTP ${res.status}).`);
  return { deviceId };
}

/** Remove one device doc (sign-out / token rotation). Idempotent. */
export async function unregisterDeviceToken(
  uid: string,
  token: string,
  deps: FcmDeps = {},
): Promise<void> {
  if (!UID_RE.test(uid)) throw new Error('Invalid user id.');
  if (!isValidPushToken(token)) throw new Error('Invalid push token.');
  const sa = requireServiceAccount(deps);
  const res = await authedFetch(
    sa, deps, `${devicesUrl(sa, uid)}/${pushTokenHash(token)}`, { method: 'DELETE' },
  );
  if (!res.ok && res.status !== 404) {
    throw new Error(`Push token removal failed (HTTP ${res.status}).`);
  }
}

interface DeviceDoc { deviceId: string; token: string }

async function listDevices(
  sa: FcmServiceAccount,
  uid: string,
  deps: FcmDeps,
): Promise<DeviceDoc[]> {
  const res = await authedFetch(
    sa, deps, `${devicesUrl(sa, uid)}?pageSize=${MAX_DEVICES_PER_USER}`, { method: 'GET' },
  );
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`Push device lookup failed (HTTP ${res.status}).`);
  const body = (await res.json().catch(() => null)) as
    | { documents?: Array<{ name?: unknown; fields?: Record<string, { stringValue?: unknown }> }> }
    | null;
  const docs = Array.isArray(body?.documents) ? body.documents : [];
  const devices: DeviceDoc[] = [];
  for (const doc of docs) {
    const token = doc.fields?.token?.stringValue;
    const name = typeof doc.name === 'string' ? doc.name : '';
    const deviceId = name.split('/').pop() || '';
    // Only well-formed docs the app/endpoint wrote; a foreign doc in the
    // collection is never sent to.
    if (isValidPushToken(token) && /^[0-9a-f]{64}$/.test(deviceId)
      && deviceId === pushTokenHash(token)) {
      devices.push({ deviceId, token });
    }
  }
  return devices;
}

// ---------------------------------------------------------------------------
// Send — FCM HTTP v1, DATA payload only (app contract, BG-14)
// ---------------------------------------------------------------------------

export interface PushPayloadInput {
  title?: string;
  body?: string;
  type?: string;
  chatId?: string;
  jobId?: string;
  needsInput?: boolean;
}

/** Normalise to the app's data keys; every value a capped string. */
export function buildPushData(input: PushPayloadInput): Record<string, string> {
  const data: Record<string, string> = {};
  const put = (key: string, value: string | undefined, max: number): void => {
    const clean = typeof value === 'string' ? value.trim().slice(0, max) : '';
    if (clean) data[key] = clean;
  };
  put('title', input.title, 200);
  put('body', input.body, 1000);
  put('type', input.type, 64);
  put('chat_id', input.chatId, 200);
  put('job_id', input.jobId, 200);
  if (input.needsInput || data.type === 'needs_input' || data.type === 'agent_needs_input') {
    data.needs_input = 'true';
    if (!data.type) data.type = 'needs_input';
  }
  return data;
}

export interface PushSendResult {
  sent: number;
  failed: number;
  pruned: number;
  devices: number;
}

/** Send one DATA message to a single device token.
 * Returns 'sent' | 'pruned' (token dead, doc removed by caller) | 'failed'. */
async function sendToToken(
  sa: FcmServiceAccount,
  token: string,
  data: Record<string, string>,
  deps: FcmDeps,
): Promise<'sent' | 'pruned' | 'failed'> {
  const high = data.needs_input === 'true';
  const res = await authedFetch(
    sa,
    deps,
    `https://fcm.googleapis.com/v1/projects/${sa.projectId}/messages:send`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          token,
          data,
          android: { priority: high ? 'HIGH' : 'NORMAL', ttl: '86400s' },
        },
      }),
    },
  );
  if (res.ok) return 'sent';
  // Dead token: FCM answers 404 UNREGISTERED — prune the device doc so
  // it is not retried forever. Other errors keep the doc (transient).
  const text = await res.text().catch(() => '');
  if (res.status === 404 && text.includes('UNREGISTERED')) return 'pruned';
  return 'failed';
}

/** Send a push to every registered device of one user. Throws
 * FcmNotConfiguredError when the service account env is absent. */
export async function sendPushToUser(
  uid: string,
  input: PushPayloadInput,
  deps: FcmDeps = {},
): Promise<PushSendResult> {
  if (!UID_RE.test(uid)) throw new Error('Invalid user id.');
  const sa = requireServiceAccount(deps);
  const data = buildPushData(input);
  if (!data.title && !data.body && !data.type) {
    throw new Error('Push payload is empty (provide title, body or type).');
  }
  const devices = await listDevices(sa, uid, deps);
  const result: PushSendResult = { sent: 0, failed: 0, pruned: 0, devices: devices.length };
  for (const device of devices) {
    try {
      const outcome = await sendToToken(sa, device.token, data, deps);
      if (outcome === 'sent') result.sent += 1;
      else if (outcome === 'pruned') {
        result.pruned += 1;
        await authedFetch(sa, deps, `${devicesUrl(sa, uid)}/${device.deviceId}`, {
          method: 'DELETE',
        }).catch(() => undefined);
      } else result.failed += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Routes — auth-guarded by Firebase ID token; uid NEVER from the body
// ---------------------------------------------------------------------------

async function requireUid(req: Request, res: ExpressResponse, deps: FcmDeps): Promise<string | null> {
  const header = req.headers.authorization || '';
  const idToken = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!idToken) {
    res.status(401).json({ error: 'Sign-in required (Firebase ID token).', code: 'AUTH_REQUIRED' });
    return null;
  }
  try {
    const verify = deps.verifyIdToken ?? verifyFirebaseIdToken;
    const profile = await verify(idToken);
    if (!profile.uid || !UID_RE.test(profile.uid)) throw new Error('no uid');
    return profile.uid;
  } catch {
    res.status(401).json({ error: 'Sign-in could not be verified.', code: 'AUTH_INVALID' });
    return null;
  }
}

function sendRouteError(res: ExpressResponse, err: unknown): void {
  if (err instanceof FcmNotConfiguredError) {
    res.status(503).json({ error: err.message, code: err.code, configured: false });
    return;
  }
  const message = err instanceof Error ? err.message : 'Push request failed.';
  const status = /invalid|empty/i.test(message) ? 400 : 502;
  res.status(status).json({ error: message });
}

export function registerFcmPushRoutes(app: Express, deps: FcmDeps = {}): void {
  app.get('/api/push/status', (_req: Request, res: ExpressResponse) => {
    const configured = deps.serviceAccount !== undefined
      ? deps.serviceAccount !== null
      : isFcmConfigured();
    res.json({ configured });
  });

  app.post('/api/push/register', (req: Request, res: ExpressResponse) => {
    void (async () => {
      const uid = await requireUid(req, res, deps);
      if (!uid) return;
      try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        // A body uid that disagrees with the verified uid is refused —
        // nobody registers a device onto another account.
        if (typeof body.uid === 'string' && body.uid && body.uid !== uid) {
          res.status(403).json({ error: 'Token can only be registered for your own account.' });
          return;
        }
        if (!isValidPushToken(body.token)) {
          res.status(400).json({ error: 'Invalid push token.' });
          return;
        }
        const { deviceId } = await registerDeviceToken(uid, body.token, {
          platform: cleanMetaString(body.platform, 32) || undefined,
          deviceModel: cleanMetaString(body.deviceModel, 128) || undefined,
          androidSdk: typeof body.androidSdk === 'number' ? body.androidSdk : undefined,
          appVersion: cleanMetaString(body.appVersion, 64) || undefined,
        }, deps);
        res.json({ ok: true, deviceId });
      } catch (err) {
        sendRouteError(res, err);
      }
    })();
  });

  app.delete('/api/push/register', (req: Request, res: ExpressResponse) => {
    void (async () => {
      const uid = await requireUid(req, res, deps);
      if (!uid) return;
      try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (!isValidPushToken(body.token)) {
          res.status(400).json({ error: 'Invalid push token.' });
          return;
        }
        await unregisterDeviceToken(uid, body.token, deps);
        res.json({ ok: true });
      } catch (err) {
        sendRouteError(res, err);
      }
    })();
  });

  // Self-send only: the caller can push their OWN devices (test button /
  // own alert). Pushing another user is server-internal
  // (sendPushToUser) and deliberately has no HTTP surface.
  app.post('/api/push/send', (req: Request, res: ExpressResponse) => {
    void (async () => {
      const uid = await requireUid(req, res, deps);
      if (!uid) return;
      try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const result = await sendPushToUser(uid, {
          title: cleanMetaString(body.title, 200) || undefined,
          body: cleanMetaString(body.body, 1000) || undefined,
          type: cleanMetaString(body.type, 64) || undefined,
          chatId: cleanMetaString(body.chat_id ?? body.chatId, 200) || undefined,
          jobId: cleanMetaString(body.job_id ?? body.jobId, 200) || undefined,
          needsInput: body.needs_input === true || body.needs_input === 'true'
            || body.needsInput === true,
        }, deps);
        res.json({ ok: true, ...result });
      } catch (err) {
        sendRouteError(res, err);
      }
    })();
  });
}
