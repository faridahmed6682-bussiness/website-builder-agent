// FCM push sender tests — service-account parsing, JWT, device register,
// DATA-payload send, dead-token prune, auth guard, not-configured honesty.
//
// Run: npx tsx server/agent/__tests__/test-fcm-push.ts
// No live Firebase: a generated RSA key stands in for the service
// account and fetch is stubbed end to end (OAuth + Firestore + FCM).

import assert from 'node:assert';
import crypto from 'node:crypto';

process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';

const {
  parseServiceAccount,
  isFcmConfigured,
  buildServiceAccountJwt,
  pushTokenHash,
  isValidPushToken,
  buildPushData,
  registerDeviceToken,
  sendPushToUser,
  registerFcmPushRoutes,
  clearFcmTokenCacheForTests,
  FcmNotConfiguredError,
} = await import('../fcmPush.ts');

let checks = 0;
const failures: string[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`ok ${checks} - ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`FAIL ${checks} - ${name}:`, err instanceof Error ? err.message : err);
  }
}

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const SA_JSON = JSON.stringify({
  type: 'service_account',
  project_id: 'test-project-1',
  client_email: 'fcm@test-project-1.iam.gserviceaccount.com',
  private_key: privatePem,
});
const sa = parseServiceAccount(SA_JSON);
assert.ok(sa, 'fixture service account parses');

const TOKEN_A = 'a'.repeat(140) + ':APA91b-test-token-a';
const TOKEN_DEAD = 'b'.repeat(140) + ':APA91b-test-token-dead';
const UID = 'firebase-uid-push-0001';

interface Captured { url: string; method: string; body: string; auth: string }
function makeFetch(captured: Captured[]): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method || 'GET';
    const headers = (init?.headers || {}) as Record<string, string>;
    captured.push({ url: u, method, body: String(init?.body || ''), auth: headers.Authorization || '' });
    const json = (status: number, obj: unknown) => new Response(JSON.stringify(obj), {
      status, headers: { 'Content-Type': 'application/json' },
    });
    if (u === 'https://oauth2.googleapis.com/token') {
      return json(200, { access_token: 'test-access-token', expires_in: 3600 });
    }
    if (u.includes('/documents/nexus_users/') && method === 'PATCH') return json(200, {});
    if (u.includes('/documents/nexus_users/') && method === 'DELETE') return json(200, {});
    if (u.includes('/devices?') && method === 'GET') {
      const doc = (token: string) => ({
        name: `projects/test-project-1/databases/(default)/documents/nexus_users/${UID}/devices/${pushTokenHash(token)}`,
        fields: { token: { stringValue: token }, ownerUid: { stringValue: UID } },
      });
      return json(200, { documents: [doc(TOKEN_A), doc(TOKEN_DEAD)] });
    }
    if (u.includes('fcm.googleapis.com/v1/projects/test-project-1/messages:send')) {
      const payload = JSON.parse(String(init?.body || '{}')) as { message?: { token?: string } };
      if (payload.message?.token === TOKEN_DEAD) {
        return json(404, { error: { status: 'UNREGISTERED', message: 'gone' } });
      }
      return json(200, { name: 'projects/test-project-1/messages/1' });
    }
    return json(500, { error: `unexpected ${method} ${u}` });
  }) as typeof fetch;
}

await check('parseServiceAccount: valid / absent / garbage / wrong shape', () => {
  assert.equal(sa.projectId, 'test-project-1');
  assert.equal(parseServiceAccount(undefined), null);
  assert.equal(parseServiceAccount(''), null);
  assert.equal(parseServiceAccount('not json'), null);
  assert.equal(parseServiceAccount('{}'), null);
  assert.equal(parseServiceAccount(JSON.stringify({
    project_id: 'test-project-1', client_email: 'someone@example.com', private_key: privatePem,
  })), null);
  // literal \n escapes in the PEM (common env-var form) are restored
  const escaped = parseServiceAccount(JSON.stringify({
    project_id: 'test-project-1',
    client_email: 'fcm@test-project-1.iam.gserviceaccount.com',
    private_key: privatePem.replace(/\n/g, '\\n'),
  }));
  assert.ok(escaped && escaped.privateKey.includes('-----BEGIN PRIVATE KEY-----\n'));
});

await check('not configured when env absent (honest, no fake send)', async () => {
  assert.equal(isFcmConfigured(), false);
  await assert.rejects(
    () => sendPushToUser(UID, { title: 'x' }, { serviceAccount: null }),
    (err: unknown) => err instanceof FcmNotConfiguredError,
  );
  await assert.rejects(
    () => registerDeviceToken(UID, TOKEN_A, {}, { serviceAccount: null }),
    (err: unknown) => err instanceof FcmNotConfiguredError,
  );
});

await check('JWT: RS256 signature verifies, claims carry both scopes', () => {
  const jwt = buildServiceAccountJwt(sa, 1_700_000_000);
  const [header, claims, signature] = jwt.split('.');
  const headerObj = JSON.parse(Buffer.from(header, 'base64url').toString()) as Record<string, string>;
  const claimsObj = JSON.parse(Buffer.from(claims, 'base64url').toString()) as Record<string, unknown>;
  assert.equal(headerObj.alg, 'RS256');
  assert.equal(claimsObj.iss, 'fcm@test-project-1.iam.gserviceaccount.com');
  assert.equal(claimsObj.aud, 'https://oauth2.googleapis.com/token');
  assert.ok(String(claimsObj.scope).includes('firebase.messaging'));
  assert.ok(String(claimsObj.scope).includes('auth/datastore'));
  assert.equal(Number(claimsObj.exp) - Number(claimsObj.iat), 3600);
  const ok = crypto.verify(
    'RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url'),
  );
  assert.equal(ok, true);
});

await check('token validation + hash matches app doc id shape', () => {
  assert.equal(isValidPushToken(TOKEN_A), true);
  assert.equal(isValidPushToken('short'), false);
  assert.equal(isValidPushToken('has space in a long enough token value'), false);
  assert.equal(isValidPushToken(42), false);
  assert.match(pushTokenHash(TOKEN_A), /^[0-9a-f]{64}$/);
  assert.equal(pushTokenHash(TOKEN_A), crypto.createHash('sha256').update(TOKEN_A).digest('hex'));
});

await check('buildPushData: app keys, caps, needs_input raises flag+type', () => {
  const data = buildPushData({
    title: '  Done  ', body: 'x'.repeat(2000), chatId: 'chat-1', jobId: 'job-1', needsInput: true,
  });
  assert.equal(data.title, 'Done');
  assert.equal(data.body.length, 1000);
  assert.equal(data.chat_id, 'chat-1');
  assert.equal(data.job_id, 'job-1');
  assert.equal(data.needs_input, 'true');
  assert.equal(data.type, 'needs_input');
  assert.deepEqual(buildPushData({}), {});
});

await check('registerDeviceToken: PATCHes app-identical doc with OAuth bearer', async () => {
  clearFcmTokenCacheForTests();
  const captured: Captured[] = [];
  const { deviceId } = await registerDeviceToken(UID, TOKEN_A, {
    platform: 'android', deviceModel: 'SM-A075F', androidSdk: 35, appVersion: '1.0.0',
  }, { serviceAccount: sa, fetchFn: makeFetch(captured) });
  assert.equal(deviceId, pushTokenHash(TOKEN_A));
  const patch = captured.find((c) => c.method === 'PATCH');
  assert.ok(patch, 'PATCH issued');
  assert.ok(patch.url.includes(`/nexus_users/${UID}/devices/${deviceId}?`));
  assert.ok(patch.url.includes('updateMask.fieldPaths=token'));
  assert.equal(patch.auth, 'Bearer test-access-token');
  const fields = (JSON.parse(patch.body) as { fields: Record<string, Record<string, string>> }).fields;
  assert.equal(fields.token.stringValue, TOKEN_A);
  assert.equal(fields.ownerUid.stringValue, UID);
  assert.equal(fields.deviceModel.stringValue, 'SM-A075F');
  assert.equal(fields.androidSdk.integerValue, '35');
  // OAuth exchange carried a jwt-bearer assertion, never the raw key
  const oauth = captured.find((c) => c.url.includes('oauth2.googleapis.com'));
  assert.ok(oauth && oauth.body.includes('grant_type=urn'));
  assert.ok(!captured.some((c) => c.body.includes('BEGIN PRIVATE KEY')));
});

await check('sendPushToUser: DATA-only v1 send, HIGH for needs_input, dead token pruned', async () => {
  clearFcmTokenCacheForTests();
  const captured: Captured[] = [];
  const result = await sendPushToUser(UID, {
    title: 'Input needed', body: 'Tap to answer', chatId: 'chat-9', jobId: 'job-9', needsInput: true,
  }, { serviceAccount: sa, fetchFn: makeFetch(captured) });
  assert.deepEqual(result, { sent: 1, failed: 0, pruned: 1, devices: 2 });
  const sends = captured.filter((c) => c.url.includes('messages:send'));
  assert.equal(sends.length, 2);
  const msg = (JSON.parse(sends[0].body) as {
    message: { data: Record<string, string>; android: { priority: string }; notification?: unknown };
  }).message;
  assert.equal(msg.notification, undefined, 'data payload only, no notification block');
  assert.equal(msg.data.chat_id, 'chat-9');
  assert.equal(msg.data.needs_input, 'true');
  assert.equal(msg.android.priority, 'HIGH');
  const prune = captured.find((c) => c.method === 'DELETE');
  assert.ok(prune && prune.url.endsWith(`/devices/${pushTokenHash(TOKEN_DEAD)}`));
});

// --- Routes with a fake Express app ---------------------------------------
type Handler = (req: unknown, res: unknown) => void;
function fakeApp(): { app: never; routes: Map<string, Handler> } {
  const routes = new Map<string, Handler>();
  const app = {
    get: (p: string, h: Handler) => routes.set(`GET ${p}`, h),
    post: (p: string, h: Handler) => routes.set(`POST ${p}`, h),
    delete: (p: string, h: Handler) => routes.set(`DELETE ${p}`, h),
  };
  return { app: app as never, routes };
}
async function call(routes: Map<string, Handler>, key: string, req: Record<string, unknown>) {
  const handler = routes.get(key);
  assert.ok(handler, `route ${key} registered`);
  let status = 200;
  let payload: Record<string, unknown> = {};
  const res = {
    status(code: number) { status = code; return res; },
    json(obj: Record<string, unknown>) { payload = obj; return res; },
  };
  handler({ headers: {}, body: {}, ...req }, res);
  await new Promise((r) => setTimeout(r, 20));
  return { status, payload };
}
const verifyOk = async (t: string) => {
  if (t !== 'good-id-token') throw new Error('bad token');
  return { uid: UID };
};

await check('routes: status honest, register auth-guarded, body uid mismatch refused', async () => {
  clearFcmTokenCacheForTests();
  const captured: Captured[] = [];
  const { app, routes } = fakeApp();
  registerFcmPushRoutes(app, { serviceAccount: sa, fetchFn: makeFetch(captured), verifyIdToken: verifyOk });

  const status = await call(routes, 'GET /api/push/status', {});
  assert.deepEqual(status.payload, { configured: true });

  const noAuth = await call(routes, 'POST /api/push/register', { body: { token: TOKEN_A } });
  assert.equal(noAuth.status, 401);
  const badAuth = await call(routes, 'POST /api/push/register', {
    headers: { authorization: 'Bearer nope' }, body: { token: TOKEN_A },
  });
  assert.equal(badAuth.status, 401);

  const mismatch = await call(routes, 'POST /api/push/register', {
    headers: { authorization: 'Bearer good-id-token' },
    body: { token: TOKEN_A, uid: 'someone-else' },
  });
  assert.equal(mismatch.status, 403);

  const badToken = await call(routes, 'POST /api/push/register', {
    headers: { authorization: 'Bearer good-id-token' }, body: { token: 'short' },
  });
  assert.equal(badToken.status, 400);

  const ok = await call(routes, 'POST /api/push/register', {
    headers: { authorization: 'Bearer good-id-token' },
    body: { token: TOKEN_A, platform: 'android', deviceModel: 'SM-A075F' },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.payload.deviceId, pushTokenHash(TOKEN_A));
  assert.ok(!JSON.stringify(ok.payload).includes(TOKEN_A), 'token never echoed back');
});

await check('routes: not-configured answers 503 FCM_NOT_CONFIGURED, status false', async () => {
  const { app, routes } = fakeApp();
  registerFcmPushRoutes(app, { serviceAccount: null, verifyIdToken: verifyOk });
  const status = await call(routes, 'GET /api/push/status', {});
  assert.deepEqual(status.payload, { configured: false });
  const reg = await call(routes, 'POST /api/push/register', {
    headers: { authorization: 'Bearer good-id-token' }, body: { token: TOKEN_A },
  });
  assert.equal(reg.status, 503);
  assert.equal(reg.payload.code, 'FCM_NOT_CONFIGURED');
  const send = await call(routes, 'POST /api/push/send', {
    headers: { authorization: 'Bearer good-id-token' }, body: { title: 'hi' },
  });
  assert.equal(send.status, 503);
});

await check('env path: FIREBASE_SERVICE_ACCOUNT_JSON read per call, invalid = not configured', () => {
  // Production reads the env var on every call (no deps seam):
  // absent/blank/garbage/wrong-shape all read as not configured,
  // a well-formed service-account JSON reads as configured.
  try {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
    assert.equal(isFcmConfigured(), false);
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = 'not json';
    assert.equal(isFcmConfigured(), false);
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({ project_id: 'x' });
    assert.equal(isFcmConfigured(), false);
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = SA_JSON;
    assert.equal(isFcmConfigured(), true);
  } finally {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
  }
  assert.equal(isFcmConfigured(), false);
});

await check('routes: DELETE register 503 when not configured; unauthenticated is 401 first', async () => {
  const { app, routes } = fakeApp();
  registerFcmPushRoutes(app, { serviceAccount: null, verifyIdToken: verifyOk });
  const del = await call(routes, 'DELETE /api/push/register', {
    headers: { authorization: 'Bearer good-id-token' }, body: { token: TOKEN_A },
  });
  assert.equal(del.status, 503);
  assert.equal(del.payload.code, 'FCM_NOT_CONFIGURED');
  assert.equal(del.payload.configured, false);
  // Auth is checked before configuration: no token -> 401, and the
  // response reveals nothing about server configuration.
  const anon = await call(routes, 'POST /api/push/register', {
    body: { token: TOKEN_A },
  });
  assert.equal(anon.status, 401);
  assert.equal(anon.payload.code, 'AUTH_REQUIRED');
});

await check('routes: self-send reaches only caller devices', async () => {
  clearFcmTokenCacheForTests();
  const captured: Captured[] = [];
  const { app, routes } = fakeApp();
  registerFcmPushRoutes(app, { serviceAccount: sa, fetchFn: makeFetch(captured), verifyIdToken: verifyOk });
  const send = await call(routes, 'POST /api/push/send', {
    headers: { authorization: 'Bearer good-id-token' },
    body: { title: 'Agent done', type: 'agent_done', chat_id: 'chat-1' },
  });
  assert.equal(send.status, 200);
  assert.equal(send.payload.sent, 1);
  assert.ok(captured.some((c) => c.url.includes(`/nexus_users/${UID}/devices?`)));
});

console.log(`\n${checks - failures.length}/${checks} checks passed`);
if (failures.length > 0) process.exit(1);
