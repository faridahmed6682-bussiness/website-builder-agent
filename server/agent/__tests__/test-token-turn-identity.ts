// Token-based turn identity tests (2026-12-06 audit follow-ups F8/F3,
// frozen diff on checkpoint e761740).
//
// Run: npx tsx server/agent/__tests__/test-token-turn-identity.ts
// Exit 0 on pass, non-zero on failure.
//
// No live Firebase needed: verifyFirebaseIdToken is stubbed via
// setFirebaseIdTokenVerifierForTests; the pairing-slot identity reads
// from a fake Firestore handle (setCloudHandleForTests). The client
// half runs the real chatWithAI against a mocked fetch, with
// getFreshGoogleIdToken stubbed through a module loader (see
// token-turn-identity-loader.mjs) — the real getter is also exercised
// directly (signed out / unconfigured under tsx -> undefined).
//
// Pins:
//   - the turn resolves the uid from a verified Firebase ID token
//     (mock verifyFirebaseIdToken);
//   - the verified token wins on conflict with the pairing-slot
//     identity AND with the server-trusted job googleSub;
//   - a verified token uid that differs from the pairing-slot uid is
//     logged loudly and the token uid still wins; matching uids log
//     nothing; a slot-read failure after a verified token never
//     blocks the token (Fix 6);
//   - a stale/invalid token falls through (turn not failed) to the job
//     googleSub, then the pairing slot, then null;
//   - a coded identity-read failure is rethrown honestly, never null;
//   - NO client-controlled uid (body/query) ever reaches a pool read:
//     the chat body parser drops googleSub/idToken/uid, the chat route
//     forwards only the Bearer token as idToken, the job route stamps
//     googleSub only from a verified Bearer token, and the turn's pool
//     reads take only turnGoogleSub;
//   - the client sends Authorization: Bearer <fresh token> on chat
//     POSTs and never puts the token in the body; signed out it sends
//     no Authorization header.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import type { Firestore } from 'firebase-admin/firestore';

// Fake Firebase uids (test fixtures only — not real account ids).
const UID_A = 'firebase-uid-aaa-00000000000000000001';
const UID_B = 'firebase-uid-bbb-00000000000000000002';
const UID_C = 'firebase-uid-ccc-00000000000000000003';
const PAIRING_A = 'c'.repeat(32);
const FAKE_TOKEN = 'fake-id-token-abc-123';

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-token-identity';

// Isolated cwd: identity files land in a tmp dir, never in the repo's
// data/ dir (the file fallback reads relative to cwd).
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-token-turn-'));
process.chdir(TMP_DIR);

// Static imports resolve BEFORE the loader below is registered, so
// this is the REAL useGoogleAuth module (used for the signed-out
// getFreshGoogleIdToken check). The loader only redirects the import
// that gemini.ts itself performs (parentURL-gated).
import { getFreshGoogleIdToken } from '../../../src/lib/useGoogleAuth.ts';

const {
  getGoogleIdentity,
  verifyFirebaseIdToken,
  setCloudHandleForTests,
  setFirebaseIdTokenVerifierForTests,
  isGoogleIdentityReadError,
  GOOGLE_IDENTITY_READ_FAILED,
} = await import('../googleSignIn.ts');

const { resolveTurnGoogleSub } = await import('../apiOrchestrator.ts');

// Redirect gemini.ts's import of ./useGoogleAuth to the controllable
// stub (token-turn-identity-token-stub.ts) so the client POST can be
// exercised signed-in AND signed-out in one process. Must run before
// the dynamic import of gemini.ts below.
register('./token-turn-identity-loader.mjs', import.meta.url);

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Minimal log capture (Fix 6): captures console.warn/error emitted
// during one call, restores both afterwards. Follows the file's
// existing console override pattern (client tests below).
async function captureLogs<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
  const logs: string[] = [];
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  try {
    const result = await fn();
    return { result, logs };
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }
}

// --- In-memory fake Firestore (only the chain googleSignIn uses) --------
// .get() fails `failGetTimes` times (transient) before answering, so the
// retry behaviour is observable via getCalls.
class FakeRef {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly path: string,
    private readonly state: { failGetTimes: number; getCalls: number; setCalls: number },
  ) {}

  collection(name: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${name}`, this.state);
  }

  doc(id: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${id}`, this.state);
  }

  get(): Promise<{ exists: boolean; data: () => unknown }> {
    this.state.getCalls += 1;
    if (this.state.failGetTimes > 0) {
      this.state.failGetTimes -= 1;
      return Promise.reject(new Error('fake Firestore unavailable'));
    }
    const data = this.store.get(this.path);
    return Promise.resolve({ exists: data !== undefined, data: () => data });
  }

  set(data: Record<string, unknown>): Promise<void> {
    this.state.setCalls += 1;
    this.store.set(this.path, { ...data });
    return Promise.resolve();
  }

  delete(): Promise<void> {
    this.store.delete(this.path);
    return Promise.resolve();
  }
}

class FakeFirestore {
  readonly store = new Map<string, unknown>();
  readonly state = { failGetTimes: 0, getCalls: 0, setCalls: 0 };

  collection(name: string): FakeRef {
    return new FakeRef(this.store, name, this.state);
  }
}

function identityDocPath(pairingId: string): string {
  return `nexus_users/test-uid/googleIdentities/${pairingId}`;
}

function validIdentity(email = 'someone.else@example.com', uid = UID_B) {
  return { uid, email, role: 'user' as const, verifiedAtMs: Date.now() };
}

function setupSlotIdentity(uid: string = UID_B): FakeFirestore {
  const fake = new FakeFirestore();
  fake.store.set(identityDocPath(PAIRING_A), validIdentity('someone.else@example.com', uid));
  setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
  return fake;
}

/** Verifier stub: 'good-token' verifies to UID_C; 'no-uid-token' and
 * 'no-email-token' return claims missing uid / email (rejected by
 * verifyFirebaseIdToken itself); anything else throws (stale/invalid). */
let verifyCalls: string[] = [];
function installVerifier(): void {
  verifyCalls = [];
  setFirebaseIdTokenVerifierForTests(async (idToken: string) => {
    verifyCalls.push(idToken);
    if (idToken === 'good-token') {
      return { uid: UID_C, email: 'token@example.com', email_verified: true };
    }
    if (idToken === 'no-uid-token') {
      return { uid: '', email: 'token@example.com', email_verified: true };
    }
    if (idToken === 'no-email-token') {
      return { uid: UID_C, email: '', email_verified: true };
    }
    throw new Error('Invalid Firebase ID token.');
  });
}

// --- Mocked fetch for the client half -------------------------------------
// Captures the chat POST and answers a minimal SSE stream carrying only
// a `done` event, so chatWithAI returns normally.
interface CapturedCall {
  url: unknown;
  init: RequestInit | undefined;
}
const fetchCalls: CapturedCall[] = [];
const realFetch = globalThis.fetch;
function installMockFetch(): void {
  fetchCalls.length = 0;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    fetchCalls.push({ url, init });
    const encoder = new TextEncoder();
    const chunk = encoder.encode('data: {"type":"done"}\n\n');
    let sent = false;
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      body: {
        getReader: () => ({
          read: async (): Promise<{ done: boolean; value?: Uint8Array }> => {
            if (!sent) {
              sent = true;
              return { done: false, value: chunk };
            }
            return { done: true, value: undefined };
          },
        }),
      },
    } as unknown as Response;
  }) as typeof fetch;
}

const TEST_DIR = path.dirname(new URL(import.meta.url).pathname);

async function main(): Promise<void> {
  const savedSignedOut = process.env.TOKEN_TEST_SIGNED_OUT;
  const originalConsoleError = console.error;
  try {
    installVerifier();

    // --- Token resolves the uid; verified token wins on conflict ---------
    await check('token: verified token resolves the uid from the verified claims', async () => {
      setupSlotIdentity(UID_B);
      const resolved = await resolveTurnGoogleSub({ pairingId: PAIRING_A, idToken: 'good-token' });
      assert.equal(resolved, UID_C);
      assert.deepEqual(verifyCalls, ['good-token'], 'the exact token string must be what gets verified');
    });

    await check('token: verified token wins over the pairing-slot identity on conflict', async () => {
      setupSlotIdentity(UID_B);
      assert.equal(await getGoogleIdentity(PAIRING_A).then((i) => i?.uid), UID_B, 'slot fixture must carry UID_B');
      const resolved = await resolveTurnGoogleSub({ pairingId: PAIRING_A, idToken: 'good-token' });
      assert.equal(resolved, UID_C, 'the slot uid must not win over a verified token');
    });

    await check('token: verified token wins over the server job googleSub on conflict', async () => {
      setupSlotIdentity(UID_B);
      const resolved = await resolveTurnGoogleSub({ pairingId: PAIRING_A, idToken: 'good-token', googleSub: UID_A });
      assert.equal(resolved, UID_C, 'the job googleSub must not win over a verified token');
    });

    // --- Fix 6: token/slot mismatch is logged loudly, token still wins --
    await check('token: token uid != slot uid returns the token uid AND logs the mismatch', async () => {
      setupSlotIdentity(UID_B);
      const { result, logs } = await captureLogs(() =>
        resolveTurnGoogleSub({ pairingId: PAIRING_A, idToken: 'good-token' }));
      assert.equal(result, UID_C, 'the verified token uid wins on mismatch');
      const mismatch = logs.filter((l) => l.includes('differs from pairing-slot uid'));
      assert.equal(mismatch.length, 1, `exactly one mismatch log expected, got: ${JSON.stringify(logs)}`);
      assert.equal(logs.length, 1, `no other log expected, got: ${JSON.stringify(logs)}`);
      assert.ok(!mismatch[0].includes(UID_C), 'the mismatch log must name no uid (token)');
      assert.ok(!mismatch[0].includes(UID_B), 'the mismatch log must name no uid (slot)');
      assert.ok(!mismatch[0].includes(PAIRING_A), 'the mismatch log must name no pairing id');
    });

    await check('token: token uid == slot uid returns the uid with no mismatch log', async () => {
      setupSlotIdentity(UID_C);
      const { result, logs } = await captureLogs(() =>
        resolveTurnGoogleSub({ pairingId: PAIRING_A, idToken: 'good-token' }));
      assert.equal(result, UID_C);
      assert.ok(
        !logs.some((l) => l.includes('differs from pairing-slot uid')),
        `no mismatch log expected, got: ${JSON.stringify(logs)}`,
      );
      assert.equal(logs.length, 0, `no log at all expected on matching uids, got: ${JSON.stringify(logs)}`);
    });

    await check('token: slot-read failure after a verified token never blocks the token', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity());
      fake.state.failGetTimes = 10;
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      const { result, logs } = await captureLogs(() =>
        resolveTurnGoogleSub({ pairingId: PAIRING_A, idToken: 'good-token' }));
      assert.equal(result, UID_C, 'the verified token uid wins even when the slot read fails');
      assert.ok(
        logs.some((l) => l.includes('Pairing-slot identity read failed after token verification')),
        `the slot-read failure must be logged, got: ${JSON.stringify(logs)}`,
      );
      assert.equal(fake.state.getCalls, 3, 'the slot read still retries exactly 3 times before giving up');
    });

    // --- Stale/invalid token falls through; the turn is NOT failed -------
    await check('token: stale token falls through to the job googleSub, turn not failed', async () => {
      setupSlotIdentity(UID_B);
      const resolved = await resolveTurnGoogleSub({ pairingId: PAIRING_A, idToken: 'stale-token', googleSub: UID_A });
      assert.equal(resolved, UID_A, 'a stale token must fall through to the job googleSub, not throw');
    });

    await check('token: stale token with no job sub falls through to the pairing slot', async () => {
      setupSlotIdentity(UID_B);
      const resolved = await resolveTurnGoogleSub({ pairingId: PAIRING_A, idToken: 'stale-token', googleSub: null });
      assert.equal(resolved, UID_B);
    });

    await check('token: stale token with nothing anywhere resolves null, not a throw', async () => {
      setCloudHandleForTests(null);
      const resolved = await resolveTurnGoogleSub({ pairingId: null, idToken: 'stale-token', googleSub: null });
      assert.equal(resolved, null, 'signed out stays signed out; a stale token never fails the turn');
    });

    await check('token: no idToken means the verifier is never called', async () => {
      setupSlotIdentity(UID_B);
      verifyCalls = [];
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A, googleSub: UID_A }), UID_A);
      assert.deepEqual(verifyCalls, [], 'absent token must not be verified');
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A }), UID_B);
      assert.deepEqual(verifyCalls, [], 'absent token must not be verified (slot path)');
    });

    await check('token: claims without uid/email are rejected and fall through to the slot', async () => {
      setupSlotIdentity(UID_B);
      // verifyFirebaseIdToken itself rejects the malformed claims.
      await assert.rejects(
        () => verifyFirebaseIdToken('no-uid-token'),
        (err: unknown) => err instanceof Error && err.message === 'Firebase ID token has no uid.',
      );
      await assert.rejects(
        () => verifyFirebaseIdToken('no-email-token'),
        (err: unknown) => err instanceof Error && err.message === 'Firebase ID token has no email.',
      );
      await assert.rejects(
        () => verifyFirebaseIdToken(''),
        (err: unknown) => err instanceof Error && err.message === 'No Firebase ID token was provided.',
      );
      // ...and the turn falls through to the slot instead of failing.
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A, idToken: 'no-uid-token' }), UID_B);
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A, idToken: 'no-email-token' }), UID_B);
    });

    // --- Coded identity-read failure: honest throw, never silent null ----
    await check('token: coded identity-read failure rethrows honestly, never null', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity());
      fake.state.failGetTimes = 10;
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      let thrown: unknown;
      try {
        await resolveTurnGoogleSub({ pairingId: PAIRING_A });
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown instanceof Error, 'must throw after retries');
      assert.equal((thrown as { code?: unknown }).code, GOOGLE_IDENTITY_READ_FAILED);
      assert.equal((thrown as Error).message, 'Could not read your Google sign-in — please try again.');
      assert.equal(isGoogleIdentityReadError(thrown), true);
      assert.equal(fake.state.getCalls, 3, 'exactly 3 read attempts, then the honest error');
    });

    // --- No client-controlled uid ever reaches a pool read ---------------
    await check('boundary: chat body parser drops googleSub/idToken/uid', async () => {
      const serverText = await fs.readFile(path.join(TEST_DIR, '..', '..', '..', 'server.ts'), 'utf-8');
      const fnAt = serverText.indexOf('export function parseOrchestratedChatRequest');
      assert.ok(fnAt !== -1, 'parseOrchestratedChatRequest must exist');
      const fnEnd = serverText.indexOf('\n}\n', fnAt);
      assert.ok(fnEnd !== -1, 'parser function end must be findable');
      const fnText = serverText.slice(fnAt, fnEnd);
      assert.ok(fnText.includes('coderEngine'), 'slice must cover the whole parser');
      assert.ok(!fnText.includes('googleSub'), 'a body googleSub must never survive parsing');
      assert.ok(!fnText.includes('idToken'), 'a body idToken must never survive parsing');
      assert.ok(!fnText.includes('uid'), 'a body uid must never survive parsing');
    });

    await check('boundary: chat route forwards only the Bearer token as idToken', async () => {
      const serverText = await fs.readFile(path.join(TEST_DIR, '..', '..', '..', 'server.ts'), 'utf-8');
      const routeAt = serverText.indexOf("app.post('/api/gemini/chat'");
      assert.ok(routeAt !== -1, 'chat route must exist');
      const routeEnd = serverText.indexOf("app.post('/api/gemini/answer-question'", routeAt);
      assert.ok(routeEnd !== -1, 'chat route end must be findable');
      const routeText = serverText.slice(routeAt, routeEnd);
      // Slice A (2026-12-10): the route no longer calls
      // handleOrchestratedChat directly — it starts a registry-owned
      // detached turn (startDetachedChatTurn) and attaches the response
      // as a subscriber. The Bearer-as-idToken boundary below is
      // unchanged; only the entry point moved.
      assert.ok(routeText.includes('startDetachedChatTurn'), 'slice must cover the route body');
      assert.ok(
        routeText.includes("...(bearerToken ? { idToken: bearerToken } : {})"),
        'only a present Bearer token is forwarded, as idToken',
      );
      assert.ok(routeText.includes("authHeader.startsWith('Bearer ')"), 'only the Bearer scheme is accepted');
      // Free-tier admission (2026-12-13) reads the caller's configured
      // keys with `googleSub: uid`, where uid came only from a verified
      // Bearer token or the pairing-slot identity — that pool-lookup
      // argument is not the turn identity. The turn itself must still
      // never carry a route-set googleSub: pin the detached-turn call
      // and require every other `googleSub:` in the route to be that
      // exact verified-uid lookup.
      const detachedAt = routeText.indexOf('startDetachedChatTurn({');
      const detachedEnd = routeText.indexOf('} catch (startErr', detachedAt);
      assert.ok(detachedAt !== -1 && detachedEnd !== -1, 'detached-turn call must be findable');
      assert.ok(!routeText.slice(detachedAt, detachedEnd).includes('googleSub'), 'the route must never set googleSub on the turn from the request');
      const googleSubUses = routeText.match(/googleSub:[^\n]*/g) || [];
      assert.ok(
        googleSubUses.every((use) => use.trim() === 'googleSub: uid,'),
        `route googleSub: uses must be only the verified-uid pool lookup, found ${JSON.stringify(googleSubUses)}`,
      );
      assert.ok(!/googleSub\s*=/.test(routeText), 'the route must never assign googleSub from the request');
      assert.ok(!routeText.includes('googleSubForRequest('), 'the route must never resolve identity from the stored slot — the Bearer credential is the only one (a comment may name googleSubForRequest)');
      assert.ok(!routeText.includes('req.query'), 'the route must never read identity from the query string');
      assert.ok(!routeText.includes('body.googleSub'), 'the route must never read a body googleSub');
      assert.ok(!routeText.includes('body.uid'), 'the route must never read a body uid');
    });

    await check('boundary: job route stamps googleSub only from a verified Bearer token', async () => {
      const serverText = await fs.readFile(path.join(TEST_DIR, '..', '..', '..', 'server.ts'), 'utf-8');
      const routeAt = serverText.indexOf("app.post('/api/jobs'");
      assert.ok(routeAt !== -1, 'jobs route must exist');
      const routeEnd = serverText.indexOf("app.get('/api/jobs'", routeAt);
      assert.ok(routeEnd !== -1, 'jobs route end must be findable');
      const routeText = serverText.slice(routeAt, routeEnd);
      assert.ok(routeText.includes('verifyFirebaseIdToken(jobToken)'), 'job googleSub must come from a verified token');
      assert.ok(
        routeText.includes('createJob(prompt, sessionId, resolvePairingId(req), jobGoogleSub)'),
        'the stamped uid is the verified one',
      );
      assert.ok(!routeText.includes('body.googleSub'), 'a body googleSub must never stamp a job');
      assert.ok(!routeText.includes('body.uid'), 'a body uid must never stamp a job');
    });

    await check('boundary: job worker passes the server-written job googleSub, never the body', async () => {
      const serverText = await fs.readFile(path.join(TEST_DIR, '..', '..', '..', 'server.ts'), 'utf-8');
      const callAt = serverText.indexOf('handleOrchestratedChat({ messages: [{ role:');
      assert.ok(callAt !== -1, 'runJobTurn call must exist');
      const callText = serverText.slice(callAt, callAt + 400);
      assert.ok(callText.includes('googleSub: job.googleSub ?? null'), 'job turn identity comes from the job record');
    });

    await check('boundary: turn pool reads take only turnGoogleSub (never body/query)', async () => {
      const orchText = await fs.readFile(path.join(TEST_DIR, '..', 'apiOrchestrator.ts'), 'utf-8');
      assert.ok(
        orchText.includes('loadSecrets(turnGoogleSub ?? undefined)') ||
        orchText.includes('loadSecrets(turnGoogleSub ?? undefined, { failOnPoolReadError: true })'),
        'the turn loads secrets with the resolved googleSub only',
      );
      assert.ok(
        orchText.includes('googleSub: turnGoogleSub ?? undefined'),
        'the router call carries the resolved googleSub only',
      );
      // Call sites only — skip the `export async function loadSecrets(...)`
      // declaration itself (its parameter list is not a call argument).
      const loadCalls = [...orchText.matchAll(/loadSecrets\(([^)]*)\)/g)]
        .filter((m) => !orchText.slice(Math.max(0, (m.index ?? 0) - 30), m.index ?? 0).includes('function '))
        .map((m) => m[1].trim());
      assert.ok(loadCalls.length > 0, 'loadSecrets call sites must exist');
      for (const arg of loadCalls) {
        assert.ok(
          arg === '' || arg === 'turnGoogleSub ?? undefined' || arg === 'turnGoogleSub ?? undefined, { failOnPoolReadError: true }'
            // Pass3 C02-M4: mutateSecrets(googleSub, ...) loads inside
            // the secrets mutex; its googleSub param only ever comes
            // from verified callers (asserted below), never body/query.
            || arg === 'googleSub ?? undefined',
          `loadSecrets must take no uid or the resolved turn uid only, got: ${arg}`,
        );
      }
      assert.ok(orchText.includes('export function mutateSecrets<T>(googleSub: string | null | undefined,'), 'mutateSecrets uid is a typed server-side param');
      assert.ok(orchText.includes('void updateSecretsKeyState(key.id, turnGoogleSub ?? undefined,'), 'auto-heal passes the resolved turn uid into mutateSecrets');
      const serverText2 = await fs.readFile(path.join(TEST_DIR, '..', '..', '..', 'server.ts'), 'utf-8');
      const secretsAt = serverText2.indexOf("app.post('/api/secrets'");
      const secretsRoute = serverText2.slice(secretsAt, secretsAt + 9000);
      assert.ok(secretsRoute.includes('const googleSub = await googleSubForRequest(req);'), 'secrets route uid comes from the verified request identity');
      assert.ok(secretsRoute.includes('await mutateSecrets(googleSub,'), 'secrets route passes only that verified uid to mutateSecrets');
      assert.ok(!secretsRoute.includes('mutateSecrets(body') && !secretsRoute.includes('mutateSecrets(req.'), 'no body/query uid reaches mutateSecrets');
      assert.ok(!orchText.includes('loadSecrets(req.'), 'no loadSecrets call may take a request field');
      assert.ok(!orchText.includes('loadSecrets(body'), 'no loadSecrets call may take a body field');
    });

    await check('boundary: resolveTurnGoogleSub ignores a body-shaped googleSub when a token verifies', async () => {
      // Even if a caller smuggled a googleSub alongside a good token,
      // the verified token wins — the field is only honoured as the
      // server-trusted job identity (see the boundary checks above).
      setupSlotIdentity(UID_B);
      const resolved = await resolveTurnGoogleSub({
        pairingId: PAIRING_A,
        idToken: 'good-token',
        googleSub: 'attacker-controlled-uid',
      });
      assert.equal(resolved, UID_C);
    });

    // --- Client: Bearer on chat POSTs --------------------------------------
    await check('client: real getFreshGoogleIdToken returns undefined when signed out', async () => {
      // Under tsx the Firebase client is unconfigured (import.meta.env
      // is absent), so the real getter reports signed out — and never
      // throws.
      assert.equal(await getFreshGoogleIdToken(), undefined);
    });

    const { chatWithAI } = await import('../../../src/lib/gemini.ts');

    await check('client: signed-in chat POST sends Authorization Bearer with the fresh token', async () => {
      delete process.env.TOKEN_TEST_SIGNED_OUT;
      installMockFetch();
      // secretsManager logs a guarded localStorage miss in Node; keep
      // the test output clean.
      console.error = () => undefined;
      try {
        await chatWithAI([{ role: 'user' }], () => {}, () => {}, 'coding', () => {}, () => {}, 'session-token-test');
      } finally {
        console.error = originalConsoleError;
      }
      assert.equal(fetchCalls.length, 1, 'exactly one chat POST');
      const call = fetchCalls[0];
      assert.equal(call.url, '/api/gemini/chat');
      assert.equal(call.init?.method, 'POST');
      const headers = call.init?.headers as Record<string, string> | undefined;
      assert.equal(headers?.['Content-Type'], 'application/json');
      assert.equal(headers?.Authorization, `Bearer ${FAKE_TOKEN}`);
    });

    await check('client: the token never appears in the chat POST body', async () => {
      const call = fetchCalls[0];
      const rawBody = String(call.init?.body ?? '');
      assert.ok(!rawBody.includes(FAKE_TOKEN), 'the raw body must not contain the token');
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      assert.ok(!('idToken' in parsed), 'the body must not carry idToken');
      assert.ok(!('googleSub' in parsed), 'the body must not carry googleSub');
      assert.ok(!('uid' in parsed), 'the body must not carry uid');
      assert.ok(!('Authorization' in parsed), 'the body must not carry Authorization');
    });

    await check('client: signed-out chat POST sends no Authorization header', async () => {
      process.env.TOKEN_TEST_SIGNED_OUT = '1';
      installMockFetch();
      console.error = () => undefined;
      try {
        await chatWithAI([{ role: 'user' }], () => {}, () => {}, 'coding', () => {}, () => {}, 'session-token-test');
      } finally {
        console.error = originalConsoleError;
      }
      delete process.env.TOKEN_TEST_SIGNED_OUT;
      assert.equal(fetchCalls.length, 1, 'exactly one chat POST');
      const headers = fetchCalls[0].init?.headers as Record<string, string> | undefined;
      assert.ok(!(headers && 'Authorization' in headers), 'signed out must send no Authorization header');
      const rawBody = String(fetchCalls[0].init?.body ?? '');
      assert.ok(!rawBody.includes(FAKE_TOKEN), 'no token anywhere when signed out');
    });
  } finally {
    setCloudHandleForTests(null);
    setFirebaseIdTokenVerifierForTests(null);
    globalThis.fetch = realFetch;
    if (savedSignedOut === undefined) delete process.env.TOKEN_TEST_SIGNED_OUT;
    else process.env.TOKEN_TEST_SIGNED_OUT = savedSignedOut;
    console.error = originalConsoleError;
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`\ntest-token-turn-identity: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-token-turn-identity: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
