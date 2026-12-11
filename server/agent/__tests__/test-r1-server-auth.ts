// Round 1 final-audit fixes, cluster F2 (server auth + browser
// server-side) — S01 H-3/M-1/M-2/M-4/M-7 + H-1, S03 H1/M1/M4/L1/L2/L5,
// S04 F-06.
//
// Run: npx tsx server/agent/__tests__/test-r1-server-auth.ts
// Exit 0 on pass, non-zero on failure.
//
// Every check below is a NEGATIVE CONTROL: pairing B must NOT reach
// pairing A's cookie store, usage rows, voice conversation, persona or
// project bytes; a missing download must NOT report the session gone;
// a restore must NOT 429 while dead tabs hold cap slots.
//
// No live services needed: all state lives in a temp cwd's data/ dir
// (chdir BEFORE importing — the agent modules resolve data paths at
// load), the worker is a fetch stub, and Firestore is absent (memory
// status runs in local mode). Route-level guards that live inside
// startServer() (cookie routes, /projects serving, revocation
// middleware) are asserted at the source level, the pattern
// test-browser-signin.ts already uses for the same routes.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PAIRING_A = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-r1-f2';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = 'https://worker.example';
process.env.BROWSER_WORKER_KEY = 'test-worker-key';
process.env.GEMINI_API_KEY = 'test-gemini-key';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r1-f2-'));
process.chdir(TMP_DIR);

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// ---------------------------------------------------------------------------
// Fetch stub (worker live endpoints): one alive tab, the rest dead.
// ---------------------------------------------------------------------------
globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  if (url.endsWith('/health')) return Promise.resolve(jsonResponse({ ok: true }));
  const frameMatch = url.match(/\/api\/live\/([^/]+)\/frame$/);
  if (frameMatch && method === 'GET') {
    const id = decodeURIComponent(frameMatch[1]);
    if (id === 'alive-1') return Promise.resolve(new Response('fake-jpeg', { status: 200 }));
    return Promise.resolve(jsonResponse({ ok: false, error: 'live session not found' }, 404));
  }
  const popupsMatch = url.match(/\/api\/live\/([^/]+)\/popups$/);
  if (popupsMatch && method === 'GET') {
    return Promise.resolve(jsonResponse({
      ok: true,
      sessionId: decodeURIComponent(popupsMatch[1]),
      popups: [{ sessionId: 'popup-1', url: 'https://popup.example/', title: 'Popup' }],
    }));
  }
  if (url.endsWith('/api/live/start') && method === 'POST') {
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 'restored-1', url: 'https://a.example/restored' }));
  }
  const statusMatch = url.match(/\/api\/live\/([^/]+)$/);
  if (statusMatch && method === 'GET') {
    const id = decodeURIComponent(statusMatch[1]);
    // R2-G2: the cap probe now uses this cheap status check (not the
    // frame), so the stub must model the worker contract for it — a
    // dead session 404s here just as it does on /frame above.
    if (id.startsWith('dead-')) return Promise.resolve(jsonResponse({ ok: false, error: 'live session not found' }, 404));
    return Promise.resolve(jsonResponse({ ok: true, sessionId: id, url: 'https://a.example/page' }));
  }
  return Promise.resolve(jsonResponse({ ok: false, error: `unexpected fetch ${method} ${url}` }, 404));
};

// ---------------------------------------------------------------------------
// Imports (after chdir + env + stub)
// ---------------------------------------------------------------------------
const { claimSession, setSessionOwnersFileForTests } = await import('../sessionOwnership.ts');
setSessionOwnersFileForTests(path.join(TMP_DIR, 'data', 'session-owners.json'));
claimSession('session_a', PAIRING_A);
claimSession('session_b', PAIRING_B);
claimSession('session_x', PAIRING_A);

const { newTurnUsage, usageTotals, persistTurnUsage, agentUsageSummary } = await import('../usage.ts');
const {
  isWorkerSessionGoneError,
  isDownloadNotFoundError,
  startLiveSession,
  adoptLiveSession,
  resetLiveSessionOwnersForTests,
  setLiveSessionOwnerForTests,
} = await import('../browserWorker.ts');
const { loadPersona, savePersona, loadPersonaWithSource, personaFileFor } = await import('../persona.ts');
const {
  registerPairing,
  removePairing,
  revokePairing,
  listPairings,
  isPairingRevoked,
  setPairingRegistryFileForTests,
} = await import('../pairingRegistry.ts');
const {
  bindVoiceConversationId,
  voiceDefaultConversationId,
  voiceLiveCapFor,
} = await import('../voiceLive.ts');
const { getStatus } = await import('../durableMemory.ts');

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
const serverSrc = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
const orchestratorSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'apiOrchestrator.ts'), 'utf8');
const intentGateSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'intentGate.ts'), 'utf8');
const durableSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'durableMemory.ts'), 'utf8');

// ---------------------------------------------------------------------------
// S03 H1 / S01 H-3 — the six cookie-store routes are owner-or-claim
// guarded (R3 S01 C-1: the owner pairing passes; a non-owner pairing
// may only import into an unclaimed store; a cookie-less caller must
// pair first). The old rule ("legacy-only", i.e. ownerKey === 'legacy')
// was the bypass: any paired caller became the owner by dropping the
// cookie. (R3: the guard is per store — google/site each get their
// own persisted claim — so the call takes the store as a third arg.)
// ---------------------------------------------------------------------------
await check('cookie stores: all six routes carry the owner-or-claim guard', () => {
  for (const route of [
    "app.get('/api/browser/live/google-cookies'",
    "app.post('/api/browser/live/google-cookies'",
    "app.delete('/api/browser/live/google-cookies'",
    "app.get('/api/browser/live/site-cookies'",
    "app.post('/api/browser/live/site-cookies'",
    "app.delete('/api/browser/live/site-cookies'",
  ]) {
    assert.ok(serverSrc.includes(route), `missing route ${route}`);
  }
  // One guard call per route handler (six), plus the helper definition.
  // R3: per-store calls — forbidNonLegacyCookieStore(req, res, 'google' | 'site').
  const calls = serverSrc.match(/forbidNonLegacyCookieStore\(req, res, '(google|site)'\)/g) || [];
  assert.strictEqual(calls.length, 6, `expected 6 guard calls, got ${String(calls.length)}`);
  assert.ok(
    serverSrc.includes('if (isOwnerRequest(req)) return false;'),
    'the guard must let the owner pairing through (R3 S01 C-1)',
  );
  assert.ok(
    serverSrc.includes("if (!canAccessCookieStore(store, ownerKeyForPairing(pairingId), { forImport: req.method === 'POST' }))"),
    'the guard must refuse non-owner pairings that cannot claim the store',
  );
  assert.ok(
    serverSrc.includes('Pair this browser first'),
    'the guard must refuse cookie-less callers (pair first)',
  );
  assert.ok(
    serverSrc.includes('Stored sign-in cookies belong to the owner.'),
    'the guard must answer 403 with a plain-words error',
  );
});

// ---------------------------------------------------------------------------
// S04 F-06 / S01 M-2 — usage returns only the caller's sessions.
// ---------------------------------------------------------------------------
await check('agent-usage: pairing B sees only its own turns, never A\'s session ids', async () => {
  const totalsA = usageTotals(newTurnUsage('session_a'));
  totalsA.requests = 3;
  totalsA.totalTokens = 300;
  await persistTurnUsage('session_a', totalsA);
  const totalsB = usageTotals(newTurnUsage('session_b'));
  totalsB.requests = 1;
  totalsB.totalTokens = 100;
  await persistTurnUsage('session_b', totalsB);
  const summaryA = await agentUsageSummary(PAIRING_A);
  assert.deepStrictEqual(summaryA.turns.map((t) => t.sessionId), ['session_a']);
  assert.strictEqual(summaryA.turnCount, 1);
  assert.strictEqual(summaryA.totalTokens, 300);
  const summaryB = await agentUsageSummary(PAIRING_B);
  assert.deepStrictEqual(summaryB.turns.map((t) => t.sessionId), ['session_b']);
  assert.strictEqual(summaryB.totalTokens, 100);
  const summaryLegacy = await agentUsageSummary('legacy');
  assert.deepStrictEqual(summaryLegacy.turns, [], 'legacy must see no second-pairing turns');
  const summaryAll = await agentUsageSummary();
  assert.strictEqual(summaryAll.turnCount, 2, 'unfiltered summary keeps the old behaviour for internal callers');
});

// ---------------------------------------------------------------------------
// S03 M1 — a missing download is not a dead session.
// ---------------------------------------------------------------------------
await check('session-gone: only the worker session-gone text counts, never a bare 404', () => {
  const sessionGone = new Error('Browser worker HTTP 404: {"error":"live session not found"}') as Error & { status?: number };
  sessionGone.status = 404;
  assert.strictEqual(isWorkerSessionGoneError(sessionGone), true);
  const missingDownload = new Error('Download not found') as Error & { status?: number };
  missingDownload.status = 404;
  assert.strictEqual(isWorkerSessionGoneError(missingDownload), false, 'a missing download id must not report sessionGone');
  assert.strictEqual(isDownloadNotFoundError(missingDownload), true);
  assert.strictEqual(isDownloadNotFoundError(sessionGone), false);
  const missingRoute = new Error('Browser worker HTTP 404: not found') as Error & { status?: number };
  missingRoute.status = 404;
  assert.strictEqual(isWorkerSessionGoneError(missingRoute), false, 'a worker deploy missing a route must not report sessionGone');
  assert.strictEqual(isWorkerSessionGoneError(new Error('boom')), false);
  const serverError = new Error('Browser worker HTTP 502: bad gateway') as Error & { status?: number };
  serverError.status = 502;
  assert.strictEqual(isWorkerSessionGoneError(serverError), false);
});

// ---------------------------------------------------------------------------
// S03 M4 — restore does not 429 while dead tabs hold cap slots.
// ---------------------------------------------------------------------------
await check('restore cap: dead tabs are all probed and dropped, oldest-alive no longer blocks restore', async () => {
  resetLiveSessionOwnersForTests();
  setLiveSessionOwnerForTests('alive-1', 'legacy');
  setLiveSessionOwnerForTests('dead-1', 'legacy');
  setLiveSessionOwnerForTests('dead-2', 'legacy');
  setLiveSessionOwnerForTests('dead-3', 'legacy');
  // 4 records = the legacy cap, oldest alive: the old code stopped at
  // the first alive probe and refused with the tab-limit error.
  const restored = await startLiveSession('https://a.example/restored', 'legacy');
  assert.strictEqual(restored.id, 'restored-1', 'restore must open a fresh session once dead slots are released');
  resetLiveSessionOwnersForTests();
});

// ---------------------------------------------------------------------------
// S03 L1 — popup adoption verifies parentage.
// ---------------------------------------------------------------------------
await check('adopt: a popup id that is not the opener\'s child is refused', async () => {
  resetLiveSessionOwnersForTests();
  const adopted = await adoptLiveSession('popup-1', 's1', 'legacy');
  assert.strictEqual(adopted.id, 'popup-1');
  resetLiveSessionOwnersForTests();
  await assert.rejects(
    () => adoptLiveSession('other-session', 's1', 'legacy'),
    /does not belong to that live browser session/,
    'adopting an unrelated live session id must be refused, not registered',
  );
  resetLiveSessionOwnersForTests();
});

// ---------------------------------------------------------------------------
// S01 M1/H-5 — persona is per pairing.
// ---------------------------------------------------------------------------
await check('persona: B\'s save lands in its own file and never touches the owner\'s', async () => {
  const savedB = await savePersona({ assistantName: 'B-Bot' }, PAIRING_B);
  assert.strictEqual(savedB.assistantName, 'B-Bot');
  // R2-P2-S19-L5: the per-pairing filename carries a hash of the raw
  // owner key — resolve it through personaFileFor, not a hard-coded name.
  const rawB = await fs.readFile(personaFileFor(PAIRING_B), 'utf-8');
  assert.ok(rawB.includes('B-Bot'), 'B persona must live in its own file');
  const ownerSnapshot = await loadPersona('legacy');
  assert.strictEqual(ownerSnapshot.assistantName, 'Nexus', 'the owner persona must be untouched by B\'s save');
  const loadedB = await loadPersona(PAIRING_B);
  assert.strictEqual(loadedB.assistantName, 'B-Bot', 'B must read back its own persona');
  const { source } = await loadPersonaWithSource(PAIRING_B);
  assert.strictEqual(source, 'local', 'a second pairing\'s persona is local-only, never cloud');
  await assert.rejects(
    fs.readFile(path.join(TMP_DIR, 'data', 'persona.json'), 'utf-8'),
    /ENOENT/,
    'no shared persona.json may be created by a second pairing\'s save',
  );
});

// ---------------------------------------------------------------------------
// S01 M-6 — pairing registry: list / revoke / unpair cleanup.
// ---------------------------------------------------------------------------
await check('pairing registry: revoke sticks, re-pair cannot revive, unpair removes', () => {
  setPairingRegistryFileForTests(path.join(TMP_DIR, 'data', 'pairings.json'));
  registerPairing(PAIRING_A);
  registerPairing(PAIRING_B);
  assert.strictEqual(listPairings().length, 2);
  assert.strictEqual(isPairingRevoked(PAIRING_A), false);
  assert.strictEqual(revokePairing(PAIRING_A), true);
  assert.strictEqual(isPairingRevoked(PAIRING_A), true);
  assert.strictEqual(revokePairing(PAIRING_A), false, 'double revoke must fail');
  registerPairing(PAIRING_A);
  assert.strictEqual(isPairingRevoked(PAIRING_A), true, 're-registering a revoked id must not revive it');
  assert.deepStrictEqual(listPairings().map((p) => p.id), [PAIRING_B]);
  assert.strictEqual(removePairing(PAIRING_A), false, 'a revoked entry is never removed by unpair cleanup');
  assert.strictEqual(removePairing(PAIRING_B), true);
  assert.deepStrictEqual(listPairings(), []);
  assert.strictEqual(isPairingRevoked('unknown-id'), false, 'unknown ids are not revoked');
  assert.strictEqual(isPairingRevoked(null), false);
});

// ---------------------------------------------------------------------------
// S01 M-1/M3 — voice conversationId is bound to the caller's pairing.
// ---------------------------------------------------------------------------
await check('voice binding: foreign conversations refused, defaults are owner-scoped, cap split per pairing', () => {
  assert.strictEqual(voiceDefaultConversationId('legacy'), 'default');
  assert.strictEqual(voiceDefaultConversationId(PAIRING_B), `voice-${PAIRING_B}`);
  assert.strictEqual(bindVoiceConversationId('default', PAIRING_B), null, 'the shared default is legacy-only');
  assert.strictEqual(bindVoiceConversationId('session_x', PAIRING_A), 'session_x');
  assert.strictEqual(bindVoiceConversationId('session_x', PAIRING_B), null, 'A\'s conversation must refuse B');
  assert.strictEqual(bindVoiceConversationId(undefined, PAIRING_B), `voice-${PAIRING_B}`);
  assert.strictEqual(voiceLiveCapFor('legacy'), 4);
  assert.strictEqual(voiceLiveCapFor(PAIRING_B), 2);
});

// ---------------------------------------------------------------------------
// S01 M-4 — pending questions carry the asking pairing (source level:
// the entry can only be created by the orchestrator's onAskQuestion).
// ---------------------------------------------------------------------------
await check('answer-question: owner stamped at creation, route 403s a foreign pairing', () => {
  assert.ok(
    orchestratorSrc.includes('ownerKey: ownerKeyForPairing(req.pairingId ?? null)'),
    'the pending-question entry must record the asking pairing',
  );
  assert.ok(
    orchestratorSrc.includes('export function pendingQuestionOwner('),
    'the route needs a pendingQuestionOwner lookup',
  );
  assert.ok(
    serverSrc.includes('pendingQuestionOwner(questionId)'),
    'the answer route must consult the asking pairing',
  );
  assert.ok(
    serverSrc.includes('This question belongs to another browser.'),
    'a foreign answer must be a 403 that leaves the question pending',
  );
});

// ---------------------------------------------------------------------------
// S01 M-7/L1 — memory status never leaks the owner's uid.
// ---------------------------------------------------------------------------
await check('memory status: non-legacy callers get no uid (local mode + cloud branch)', async () => {
  const statusB = await getStatus(PAIRING_B);
  assert.strictEqual(statusB.uid, null);
  assert.strictEqual(statusB.uidLinked, false);
  assert.ok(
    durableSrc.includes("uid: owner === 'legacy' ? cloudUid : null"),
    'the cloud branch must return the uid to the legacy owner only',
  );
  assert.ok(!durableSrc.includes('uid: cloudUid,'), 'no unconditional uid return may remain');
});

// ---------------------------------------------------------------------------
// S01 H-1 — /projects serving is ownership-checked (source level: the
// static mount is inside startServer and cannot be imported).
// ---------------------------------------------------------------------------
await check('projects serving: first path segment is ownership-checked before the static mount', () => {
  // R2P3-S22-M1: the segment is derived from the CANONICAL path
  // (symlink target + directory index.html), and every segment is
  // ownership-checked — stricter than the lexical first segment.
  assert.ok(
    serverSrc.includes("if (seg && !ownerMatches(getSessionOwner(seg) ?? 'legacy', callerKey))"),
    'the /projects middleware must 403 a foreign session id (owner pairing may still fetch legacy-owned sessions, R3 S01 C-1)',
  );
  const projectsIdx = serverSrc.indexOf("app.use('/projects', express.static");
  const guardIdx = serverSrc.indexOf("getSessionOwner(seg) ?? 'legacy'");
  assert.ok(guardIdx !== -1 && guardIdx < projectsIdx, 'the ownership check must run before express.static');
});

// ---------------------------------------------------------------------------
// S01 M-6 (server part) — revocation middleware + pairings endpoints.
// ---------------------------------------------------------------------------
await check('revocation: middleware refuses revoked ids; owner-only list/revoke endpoints exist', () => {
  assert.ok(serverSrc.includes('isPairingRevoked(resolvePairingId(req))'), 'the /api middleware must check revocation');
  assert.ok(serverSrc.includes("app.get('/api/auth/pairings'"), 'owner list endpoint must exist');
  assert.ok(serverSrc.includes("app.post('/api/auth/pairings/:id/revoke'"), 'owner revoke endpoint must exist');
  assert.ok(serverSrc.includes('Pairing management belongs to the owner.'), 'pairing management must be legacy-only');
  assert.ok(serverSrc.includes('clearPairingIdCookie(res, req)'), 're-pairing a revoked browser must mint a fresh id'); // R2-P2-S06-L8: req for the Secure-cookie decision
});

// ---------------------------------------------------------------------------
// S03 L2/L5 — keep-alive counts the caller; viewport fails honestly.
// ---------------------------------------------------------------------------
await check('keep-alive + viewport: per-caller count, half size is a 400, bounds are a 400', () => {
  // R2-P2-S08-L4: keptAlive is the ACCEPTED count registerLiveTabs
  // returns for this owner (ownIds is already filtered to the
  // caller's own sessions) — reporting ownIds.length claimed success
  // for tabs the cap silently dropped.
  assert.ok(
    serverSrc.includes('const ownIds = [...new Set(ids.filter((id) => canAccessLiveSession(id, owner)))];'),
    'keep-alive must filter to the caller\'s own tabs before registering',
  );
  assert.ok(
    serverSrc.includes('keptAlive: registerLiveTabs(ownIds, { ownerKey: owner })'),
    'keptAlive must count the caller\'s own ACCEPTED tabs, not every id it presented',
  );
  assert.ok(
    serverSrc.includes('Pass width and height together'),
    'a half-specified viewport must 400, not silently fall back to desktop',
  );
  assert.ok(
    serverSrc.includes('/Viewport must be/i.test(errMsg(err))'),
    'an out-of-range viewport must map to 400, not 502',
  );
});

// ---------------------------------------------------------------------------
// R1 merge — persona prompt paths are owner-threaded: a second pairing's
// task turn and casual turn must build prompts from ITS persona, not the
// legacy one (F2 sharded storage + routes, but these two call sites still
// loaded loadPersona() with no owner).
// STALE-SPELLING NOTE (2026-12-06, fix-29 persona slice): the task turn
// no longer inlines ownerKeyForPairing(...) at the load call — the turn
// hoists it into `turnOwnerKey` (apiOrchestrator.ts: the non-resume branch
// is ownerKeyForPairing(req.pairingId ?? null); the resume branch reuses
// the checkpoint's ownerKey, which the resume path already verified
// against the caller), and the load is loadPersona(turnOwnerKey).
// loadPersona takes an ownerKey only — there is no googleSub persona
// store — so the caller-scoping is the ownerKey threading, unchanged in
// substance. The assertions below pin the definition AND the use, so a
// future bare loadPersona() or a turnOwnerKey that stops deriving from
// the caller's pairing still fails this check.
// ---------------------------------------------------------------------------
await check('persona prompts: task + casual turns load the caller\'s persona, never bare legacy', () => {
  const turnOwnerKeyDef = orchestratorSrc.indexOf('const turnOwnerKey =');
  assert.ok(turnOwnerKeyDef >= 0, 'the turn must hoist the caller\'s owner key into turnOwnerKey');
  const turnOwnerKeyBody = orchestratorSrc.slice(turnOwnerKeyDef, turnOwnerKeyDef + 300);
  assert.ok(
    turnOwnerKeyBody.includes('ownerKeyForPairing(req.pairingId ?? null)'),
    'turnOwnerKey must derive from the caller\'s pairing id (resume branch: the checkpoint ownerKey)',
  );
  assert.ok(
    orchestratorSrc.includes('loadPersona(turnOwnerKey)'),
    'the task-turn persona load must pass the caller\'s owner key (turnOwnerKey)',
  );
  assert.ok(
    orchestratorSrc.includes('getCasualSystem(sessionId, ownerKeyForPairing(req.pairingId ?? null))'),
    'the casual-turn system prompt must pass the caller\'s owner key',
  );
  assert.ok(
    intentGateSrc.includes('async function getCasualSystem(conversationId?: string, ownerKey = \'legacy\')'),
    'getCasualSystem must accept the owner key',
  );
  assert.ok(intentGateSrc.includes('loadPersona(ownerKey)'), 'getCasualSystem must load the passed owner\'s persona');
  assert.ok(!orchestratorSrc.includes('await loadPersona()'), 'no bare loadPersona() may remain in the orchestrator');
  assert.ok(!intentGateSrc.includes('await loadPersona()'), 'no bare loadPersona() may remain in the intent gate');
});

// ---------------------------------------------------------------------------
// Verdict
// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\nr1-server-auth: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
} else {
  console.log(`\nr1-server-auth: ${String(checks)}/${String(checks)} checks passed`);
}
