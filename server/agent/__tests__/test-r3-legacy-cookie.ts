// Round-3 final audit — legacy-cookie cluster (S01 C-1 / M-6 / M-3,
// S03 M2). The R3 proof cases, as negative controls.
//
//   C-1  "Legacy owner" was cookie-absence: any paired caller became
//        the owner by dropping the pairing cookie (live proof: bash
//        200, lint 200, pairing-list 200 with Bearer only). Now owner
//        powers need a pairing id recorded server-side as an owner
//        pairing (first-pair-wins + adoption); no-cookie is never the
//        owner; revocation holds with or without the cookie.
//   M-6  The owner's own second browser (paired after Feature B) got
//        403 on Verify/Lint/Install — it passes once adopted.
//   M-3  SSRF allowlist bypassable via HTTP redirect: fetchAllowlisted
//        re-validates every redirect target.
//   S03 M2  browse_resume harvested cookies from any model-supplied
//        session id with no ownership check.
//
// Run: npx tsx server/agent/__tests__/test-r3-legacy-cookie.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services: all state lives in a temp cwd's data/ dir (chdir
// BEFORE importing — the agent modules resolve data paths at load),
// the worker is a fetch stub, the WS upgrades run against a real
// local HTTP server with stubbed voice-live deps.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';

const PAIRING_OWNER = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);
const PAIRING_C = 'cc'.repeat(16);
const TOKEN = 'r3-legacy-cookie-test-token-0123456789abcdef';
const WORKER_KEY = 'fake-worker-key-for-tests-only';

process.env.SERVER_AUTH_TOKEN = TOKEN;
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = WORKER_KEY;
process.env.GEMINI_API_KEY = 'test-gemini-key-for-r3-legacy-cookie';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r3-legacy-cookie-'));
process.chdir(TMP_DIR);

// A legacy-owned session: stored data, no ownership record — the
// owner's pre-Feature-B chat/project.
await fs.mkdir(path.join(TMP_DIR, 'data', 'chats'), { recursive: true });
await fs.writeFile(
  path.join(TMP_DIR, 'data', 'chats', 'session_legacy.json'),
  JSON.stringify({ id: 'session_legacy', title: 'legacy shop', createdAt: 1000, updatedAt: 2000, messages: [{ role: 'user', content: 'hello legacy' }] }),
  'utf-8',
);
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_legacy'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_legacy', 'index.html'), '<html><body>legacy</body></html>', 'utf-8');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

function fakeReq(pairingId: string | null): import('express').Request {
  const cookie = pairingId ? `nexus_pair_id=${pairingId}` : '';
  return { headers: { cookie } } as unknown as import('express').Request;
}

// ---------------------------------------------------------------------------
// A. Owner registry + session equivalence (guard level)
// ---------------------------------------------------------------------------
const { isOwnerRequest } = await import('../../auth.ts');
const {
  registerPairing,
  adoptOwnerPairing,
  revokePairing,
  isOwnerPairing,
  listPairings,
} = await import('../pairingRegistry.ts');
const {
  claimSession,
  ensureSessionAccess,
  filterOwnedSessionIds,
  newSessionId,
  ownerMatches,
} = await import('../sessionOwnership.ts');

await check('C-1 first-pair-wins: the first registration claims ownership', () => {
  registerPairing(PAIRING_OWNER);
  assert.strictEqual(isOwnerPairing(PAIRING_OWNER), true);
  assert.strictEqual(isOwnerRequest(fakeReq(PAIRING_OWNER)), true);
});
await check('C-1 a second pairing is NOT the owner', () => {
  registerPairing(PAIRING_B);
  assert.strictEqual(isOwnerPairing(PAIRING_B), false);
  assert.strictEqual(isOwnerRequest(fakeReq(PAIRING_B)), false);
});
await check('C-1 no cookie is NEVER the owner (the R3 proof case)', () => {
  assert.strictEqual(isOwnerRequest(fakeReq(null)), false);
  assert.strictEqual(isOwnerPairing(null), false);
  assert.strictEqual(isOwnerPairing(undefined), false);
  assert.strictEqual(isOwnerPairing('dd'.repeat(16)), false);
});
await check('M-6 adoption promotes a second browser; revoke clears it', () => {
  registerPairing(PAIRING_C);
  assert.strictEqual(adoptOwnerPairing(PAIRING_C), true);
  assert.strictEqual(isOwnerPairing(PAIRING_C), true);
  assert.strictEqual(isOwnerRequest(fakeReq(PAIRING_C)), true);
  assert.strictEqual(adoptOwnerPairing('ee'.repeat(16)), false, 'unknown id must not adopt');
  assert.strictEqual(revokePairing(PAIRING_C), true);
  assert.strictEqual(isOwnerPairing(PAIRING_C), false);
  assert.strictEqual(isOwnerRequest(fakeReq(PAIRING_C)), false);
  assert.strictEqual(revokePairing(PAIRING_C), false, 'already revoked');
});
await check('C-1 pairing list marks the owner (revoked entries excluded)', () => {
  const list = listPairings();
  const ownerEntry = list.find((x) => x.id === PAIRING_OWNER);
  assert.ok(ownerEntry && ownerEntry.isOwner, `owner entry: ${JSON.stringify(list)}`);
  assert.ok(list.some((x) => x.id === PAIRING_B && !x.isOwner), `B entry: ${JSON.stringify(list)}`);
  assert.ok(!list.some((x) => x.id === PAIRING_C), 'revoked C must not be listed');
});
await check('C-1 owner pairing can use legacy-owned sessions; B cannot', () => {
  assert.strictEqual(ensureSessionAccess('session_legacy', PAIRING_OWNER), true);
  assert.strictEqual(ensureSessionAccess('session_legacy', PAIRING_B), false);
  assert.strictEqual(ensureSessionAccess('session_legacy', null), true, 'legacy caller keeps legacy access');
  assert.strictEqual(ownerMatches('legacy', PAIRING_OWNER), true);
  assert.strictEqual(ownerMatches('legacy', PAIRING_B), false);
  assert.strictEqual(ownerMatches(PAIRING_B, PAIRING_OWNER), false);
});
await check('C-1 session listing: owner pairing sees legacy ids, B does not', () => {
  claimSession('session_b', PAIRING_B);
  const ownerList = filterOwnedSessionIds(['session_legacy', 'session_b', 'session_brand_new'], PAIRING_OWNER);
  assert.deepStrictEqual(ownerList, ['session_legacy']);
  const bList = filterOwnedSessionIds(['session_legacy', 'session_b', 'session_brand_new'], PAIRING_B);
  assert.deepStrictEqual(bList, ['session_b']);
  const legacyList = filterOwnedSessionIds(['session_legacy', 'session_b', 'session_brand_new'], null);
  assert.deepStrictEqual(legacyList, ['session_legacy', 'session_brand_new']);
});
await check('M-4 session ids are crypto-random, not Date.now()', () => {
  const ids = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const id = newSessionId();
    assert.match(id, /^session_[0-9a-f]{32}$/, id);
    ids.add(id);
  }
  assert.strictEqual(ids.size, 200, 'ids must be unique');
});

// ---------------------------------------------------------------------------
// B. SSRF redirect (fetchAllowlisted with a stubbed fetch)
// ---------------------------------------------------------------------------
const { fetchAllowlisted, isSsrfRefusal } = await import('../ssrfFetch.ts');

function stubResponse(body: string, status = 200, headers?: Record<string, string>): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain', ...(headers || {}) } });
}

await check('M-3 redirect to a loopback target is refused (no second fetch)', async () => {
  const calls: string[] = [];
  const stub = (url: string): Promise<Response> => {
    calls.push(url);
    if (calls.length === 1) {
      return Promise.resolve(stubResponse('', 302, { location: 'http://127.0.0.1:9/secret' }));
    }
    return Promise.resolve(stubResponse('pwned', 200));
  };
  let err: unknown = null;
  try {
    await fetchAllowlisted('http://8.8.8.8/redirect', { fetchImpl: stub });
  } catch (e: unknown) {
    err = e;
  }
  assert.ok(isSsrfRefusal(err), `expected SsrfRefusalError, got ${String(err)}`);
  assert.strictEqual(calls.length, 1, `loopback target must never be fetched, calls: ${JSON.stringify(calls)}`);
});
await check('M-3 redirect to a metadata address is refused', async () => {
  const stub = (): Promise<Response> => Promise.resolve(stubResponse('', 302, { location: 'http://169.254.169.254/latest/meta-data/' }));
  await assert.rejects(fetchAllowlisted('http://8.8.8.8/redirect', { fetchImpl: stub }), isSsrfRefusal);
});
await check('M-3 a direct loopback URL is refused without any fetch', async () => {
  let calls = 0;
  const stub = (): Promise<Response> => {
    calls += 1;
    return Promise.resolve(stubResponse('pwned', 200));
  };
  await assert.rejects(fetchAllowlisted('http://127.0.0.1:3000/api/chats', { fetchImpl: stub }), isSsrfRefusal);
  assert.strictEqual(calls, 0);
});
await check('M-3 a same-origin public redirect is still followed', async () => {
  const calls: string[] = [];
  const stub = (url: string): Promise<Response> => {
    calls.push(url);
    if (url === 'http://8.8.8.8/a') return Promise.resolve(stubResponse('', 302, { location: '/b' }));
    return Promise.resolve(stubResponse('final', 200));
  };
  const res = await fetchAllowlisted('http://8.8.8.8/a', { fetchImpl: stub });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(await res.text(), 'final');
  assert.deepStrictEqual(calls, ['http://8.8.8.8/a', 'http://8.8.8.8/b']);
});
await check('M-3 a cross-origin redirect drops the Authorization header', async () => {
  const seen: Array<Record<string, string>> = [];
  const stub = (_url: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    seen.push({ authorization: headers.get('authorization') || '' });
    if (seen.length === 1) return Promise.resolve(stubResponse('', 302, { location: 'http://1.1.1.1/b' }));
    return Promise.resolve(stubResponse('final', 200));
  };
  const res = await fetchAllowlisted('http://8.8.8.8/a', {
    headers: { Authorization: 'Bearer test-server-token' },
    fetchImpl: stub,
  });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(seen[0].authorization, 'Bearer test-server-token');
  assert.strictEqual(seen[1].authorization, '', 'credential must not leak to the redirect target');
});
await check('M-3 a redirect loop is refused after the hop limit', async () => {
  const stub = (): Promise<Response> => Promise.resolve(stubResponse('', 302, { location: 'http://8.8.8.8/a' }));
  await assert.rejects(fetchAllowlisted('http://8.8.8.8/a', { fetchImpl: stub }), isSsrfRefusal);
});

// ---------------------------------------------------------------------------
// C. browse_resume ownership (model path, worker stubbed)
// ---------------------------------------------------------------------------
const { executeServerTool } = await import('../geminiService.ts');
const {
  recordBrowseJob,
  setBrowseJobsFileForTests,
  resetBrowseJobsForTests,
} = await import('../browseJobRegistry.ts');
const {
  setLiveSessionOwnerForTests,
  resetLiveSessionOwnersForTests,
} = await import('../browserWorker.ts');
const { initServerAuth } = await import('../../auth.ts');

// R2 M-2: browse_resume enforces ownership against the
// pairing-stamped browse-job registry (fail closed on unknown ids) —
// these checks register their jobs there first, like a browse_job
// call would have created them. The registry file lives in the temp
// cwd's data/ dir, like everything else in this file.
setBrowseJobsFileForTests(path.join(TMP_DIR, 'data', 'browse-jobs.json'));
resetBrowseJobsForTests();
const WORKER_URL = 'http://127.0.0.1:1';

await initServerAuth();

// Worker stub: cookies for a live session, resume for a job. Anything
// else is a 404 — a harvest that must not happen must not call fetch.
const fetchLog: string[] = [];
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  fetchLog.push(`${method} ${url}`);
  const cookiesMatch = url.match(/\/api\/live\/([^/]+)\/cookies$/);
  if (cookiesMatch && method === 'GET') {
    return Promise.resolve(jsonResponse({ cookies: [{ name: 'sid', value: 'abc', domain: 'example.com' }] }));
  }
  const resumeMatch = url.match(/\/api\/job\/([^/]+)\/resume$/);
  if (resumeMatch && method === 'POST') {
    return Promise.resolve(jsonResponse({ ok: true }));
  }
  return Promise.resolve(jsonResponse({ ok: false, error: 'unexpected call' }, 404));
};

resetLiveSessionOwnersForTests();
setLiveSessionOwnerForTests('live-a', PAIRING_OWNER);
setLiveSessionOwnerForTests('live-b', PAIRING_B);

async function resume(
  args: Record<string, unknown>,
  execCtx: { sessionId: string; pairingId: string | null; liveSessionId?: string },
): Promise<Record<string, unknown>> {
  const out: unknown = await executeServerTool('browse_resume', args, () => {}, execCtx);
  assert.ok(out && typeof out === 'object', `browse_resume returned non-object: ${String(out)}`);
  return out as Record<string, unknown>;
}

await check('S03 M2 cross-pairing harvest is refused (no worker call)', async () => {
  fetchLog.length = 0;
  // The job belongs to the CALLER (pairing B), so the job check passes
  // and the refusal below proves the HARVEST check: live-a is the
  // owner's tab, and B must not harvest its cookies.
  await recordBrowseJob('job-x', PAIRING_B, WORKER_URL);
  const out = await resume(
    { jobId: 'job-x', sessionId: 'live-a' },
    { sessionId: 'session_b', pairingId: PAIRING_B },
  );
  assert.strictEqual(typeof out.error, 'string', `expected an error, got ${JSON.stringify(out)}`);
  assert.ok((out.error as string).includes('belongs to another browser'), out.error as string);
  assert.ok(!fetchLog.some((c) => c.includes('/cookies')), `harvest must not run: ${JSON.stringify(fetchLog)}`);
});
await check('S03 M2 the owner harvests its own tab and resumes', async () => {
  fetchLog.length = 0;
  // Pass3 C07-L9: recordBrowseJob is keep-first on owner mismatch —
  // job-x already belongs to pairing B and can never transfer to the
  // owner, so the owner's own job gets its own id.
  await recordBrowseJob('job-x-owner', PAIRING_OWNER, WORKER_URL);
  const out = await resume(
    { jobId: 'job-x-owner', sessionId: 'live-a' },
    { sessionId: 'session_a', pairingId: PAIRING_OWNER },
  );
  assert.strictEqual(out.success, true, JSON.stringify(out));
  const msg = typeof out.message === 'string' ? out.message : '';
  assert.ok(msg.includes('1 harvested cookie'), msg);
  assert.ok(fetchLog.some((c) => c.includes('/api/live/live-a/cookies')), `cookies never harvested: ${JSON.stringify(fetchLog)}`);
  assert.ok(fetchLog.some((c) => c.includes('/api/job/job-x-owner/resume')), `job never resumed: ${JSON.stringify(fetchLog)}`);
});
await check('S03 M2 the turn default tab (own) passes without a sessionId arg', async () => {
  await recordBrowseJob('job-x-owner', PAIRING_OWNER, WORKER_URL);
  const out = await resume(
    { jobId: 'job-x-owner' },
    { sessionId: 'session_a', pairingId: PAIRING_OWNER, liveSessionId: 'live-a' },
  );
  assert.strictEqual(out.success, true, JSON.stringify(out));
});
await check('S03 M2 resuming another pairing job is refused (job ownership)', async () => {
  // The job is pairing-stamped to the owner in the browse-job
  // registry (R2 M-2: the background-job registry never contained
  // browser-worker jobs, so the old createJob setup proved nothing
  // about browse_resume). B resumes it from its own tab — the
  // refusal must come from the job check, before any harvest.
  await recordBrowseJob('job-y', PAIRING_OWNER, WORKER_URL);
  const out = await resume(
    { jobId: 'job-y', sessionId: 'live-b' },
    { sessionId: 'session_b', pairingId: PAIRING_B },
  );
  assert.strictEqual(typeof out.error, 'string', `expected an error, got ${JSON.stringify(out)}`);
  assert.ok((out.error as string).includes('belongs to another browser'), out.error as string);
});
await check('S03 M2 the job owner resumes its own job from its own tab', async () => {
  await recordBrowseJob('job-y', PAIRING_OWNER, WORKER_URL);
  const out = await resume(
    { jobId: 'job-y', sessionId: 'live-a' },
    { sessionId: 'session_a', pairingId: PAIRING_OWNER },
  );
  assert.strictEqual(out.success, true, JSON.stringify(out));
});

// ---------------------------------------------------------------------------
// D. WS upgrades: revocation holds (voice live + screencast)
// ---------------------------------------------------------------------------
// No worker for this section: the screencast owner control must fail
// at the worker-config step (503), proving it passed auth + revocation
// + ownership — never at a 403.
delete process.env.BROWSER_WORKER_URL;
delete process.env.BROWSER_WORKER_KEY;

const { attachVoiceLive, closeAllVoiceLiveSessions } = await import('../voiceLive.ts');
const { attachLiveScreencast, closeAllLiveScreencasts } = await import('../liveScreencastProxy.ts');

const server: Server = createServer((_req, res) => {
  res.statusCode = 404;
  res.end();
});
attachVoiceLive(server, {
  listKeys: () => Promise.resolve(['test-key']),
  keyStore: {
    isUsable: () => Promise.resolve(true),
    isOverBudget: () => Promise.resolve(false),
    lease: () => Promise.resolve(true),
    release: () => Promise.resolve(),
    recordSuccess: () => Promise.resolve(),
    recordFailure: () => Promise.resolve(),
  },
  connectLive: () => Promise.resolve({
    sendRealtimeInput: () => undefined,
    sendClientContent: () => undefined,
    close: () => undefined,
  }),
  recorder: {
    saveTurn: () => Promise.resolve(),
    recordTurn: () => Promise.resolve(),
  },
  watchdogMs: 60000,
});
attachLiveScreencast(server);
await new Promise<void>((resolve) => {
  server.listen(0, '127.0.0.1', () => { resolve(); });
});
const port = (server.address() as AddressInfo).port;
const base = `http://127.0.0.1:${String(port)}`;

function connectWs(url: string, headers: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => {
      if (!settled) {
        settled = true;
        resolve(ws);
      }
    });
    ws.once('unexpected-response', (_req, res) => {
      if (!settled) {
        settled = true;
        reject(new Error(`HTTP ${String(res.statusCode)}`));
      }
    });
    ws.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}


// Pass1 A08-05: non-retryable voice refusals accept the upgrade, send
// a coded error frame, then close 1008 (client stops wake-retrying).
async function expectVoiceCodedRefusal(url: string, headers: Record<string, string>, code: string): Promise<void> {
  const seen = await new Promise<{ codes: string[]; closeCode: number }>((resolve, reject) => {
    const codes: string[] = [];
    const ws = new WebSocket(url, { headers });
    const timer = setTimeout(() => reject(new Error(`no coded refusal within 5s (codes: ${codes.join(',')})`)), 5000);
    ws.on('message', (data: unknown) => {
      try {
        const parsed = JSON.parse(String(data)) as { code?: unknown };
        if (typeof parsed.code === 'string') codes.push(parsed.code);
      } catch { /* ignore */ }
    });
    ws.once('close', (closeCode: number) => {
      clearTimeout(timer);
      resolve({ codes, closeCode });
    });
    ws.once('error', () => { /* close follows */ });
  });
  assert.ok(seen.codes.includes(code), `expected coded refusal ${code}, got ${seen.codes.join(',') || '(none)'}`);
  assert.strictEqual(seen.closeCode, 1008);
}

const cookieFor = (pairingId: string | null): string => {
  const parts = [`nexus_auth=${TOKEN}`];
  if (pairingId) parts.push(`nexus_pair_id=${pairingId}`);
  return parts.join('; ');
};

await check('D screencast: B cannot watch A\'s live tab (403)', async () => {
  let err: unknown = null;
  try {
    const ws = await connectWs(`${base}/api/browser/live/stream-ws?sessionId=live-a`, { Cookie: cookieFor(PAIRING_B) });
    ws.close();
  } catch (e: unknown) {
    err = e;
  }
  assert.ok(err instanceof Error && err.message.includes('403'), `expected HTTP 403, got ${String(err)}`);
});
await check('D screencast: the owner passes the checks (503 = no worker, not a 403)', async () => {
  let err: unknown = null;
  try {
    const ws = await connectWs(`${base}/api/browser/live/stream-ws?sessionId=live-a`, { Cookie: cookieFor(PAIRING_OWNER) });
    ws.close();
  } catch (e: unknown) {
    err = e;
  }
  assert.ok(err instanceof Error && err.message.includes('503'), `expected HTTP 503 (past the checks), got ${String(err)}`);
});
await check('D voice: a revoked pairing is refused with coded pairing-revoked (pass1 A08-05)', async () => {
  assert.strictEqual(revokePairing(PAIRING_B), true);
  await expectVoiceCodedRefusal(`${base}/api/voice/live`, { Cookie: cookieFor(PAIRING_B) }, 'pairing-revoked');
});
await check('D screencast: a revoked pairing is refused at upgrade (403)', async () => {
  let err: unknown = null;
  try {
    const ws = await connectWs(`${base}/api/browser/live/stream-ws?sessionId=live-b`, { Cookie: cookieFor(PAIRING_B) });
    ws.close();
  } catch (e: unknown) {
    err = e;
  }
  assert.ok(err instanceof Error && err.message.includes('403'), `expected HTTP 403, got ${String(err)}`);
});
await check('D voice: the owner opens a call (upgrade passes)', async () => {
  const ws = await connectWs(`${base}/api/voice/live?token=${TOKEN}`, { Cookie: cookieFor(PAIRING_OWNER) });
  assert.strictEqual(ws.readyState, WebSocket.OPEN);
  ws.close();
});
await check('D voice: a cookie-less caller is refused (SEC-H1 close)', async () => {
  // SEC-H1 (full-code audit, Phase 2): the old "unprivileged use
  // preserved" behaviour let a token-authenticated caller with no
  // pairing cookie open a voice call as the legacy owner — and a
  // spoken turn runs the typed-message path in-process, so that call
  // could read/write the owner's legacy-owned data. A revoked browser
  // knows the server token (it was given it at pair time), so the
  // token alone cannot stand in for a pairing any more. Pair first
  // (the lock screen is the recovery path, as for /api).
  await expectVoiceCodedRefusal(`${base}/api/voice/live`, { Cookie: cookieFor(null) }, 'pairing-required');
});

await closeAllVoiceLiveSessions();
closeAllLiveScreencasts();
await new Promise<void>((resolve) => {
  server.close(() => { resolve(); });
});

if (failures.length > 0) {
  console.error(`r3-legacy-cookie: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  console.error(`  (temp cwd left at ${TMP_DIR} for inspection)`);
  process.exit(1);
}
console.log(`r3-legacy-cookie: all ${String(checks)} checks passed`);
