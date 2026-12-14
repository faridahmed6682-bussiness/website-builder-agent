// Round-1 security audit fixes (2026-12-03) — M1/M2/M3 + L1-L9.
//
// Every check below is a NEGATIVE CONTROL where the finding allows it:
// a Firebase file must NOT reach the push, a second pairing's keys must
// NOT be selectable for another pairing's calls, a non-owner's gated
// route must NOT execute, a symlink must NOT be zipped — each assertion
// FAILS on the pre-fix behaviour and passes only with the fix.
//
// Run: npx tsx server/agent/__tests__/test-r1-security-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: all state lives in a temp cwd's data/ dir
// (chdir BEFORE importing — the agent modules resolve data paths at
// load), keys are fake values, no network is touched (the GitHub-token
// store uses a stubbed fetch for Octokit, like
// test-github-token-persist.ts). Route-level gates that live inside
// startServer() are asserted at the source level, the pattern
// test-a20-security.ts already uses for the same routes — plus the
// shared predicates they gate on are exercised functionally.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import AdmZip from 'adm-zip';

const PAIRING_A = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const FAKE_ENV_GEMINI = 'fake-env-gemini-key-0000000000000000000001';
const FAKE_ENV_GROQ = 'fake-env-groq-key-0000000000000000000001';
const FAKE_FIREBASE_KEY = 'AIzaFakeKeyForTest000000000000000000';

process.env.SERVER_AUTH_TOKEN = 'r1-test-server-token-0123456789abcdef';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = '';
process.env.GEMINI_API_KEYS = FAKE_ENV_GEMINI;
process.env.GROQ_API_KEY = '';
process.env.GROQ_API_KEYS = FAKE_ENV_GROQ;
process.env.OPENROUTER_API_KEYS = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r1-secfix-'));
const OUTSIDE_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r1-secfix-outside-'));
process.chdir(TMP_DIR);

// --- Fixtures ---------------------------------------------------------------
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_fb'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_fb', 'src', 'lib'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_legacy'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_fb', 'index.html'), '<html>shop</html>\n', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_fb', 'app.js'), 'console.log("shop");\n', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_fb', 'firebase.js'), `export const apiKey = "${FAKE_FIREBASE_KEY}";\n`, 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_fb', 'src', 'lib', 'firebase.ts'), `export const apiKey = "${FAKE_FIREBASE_KEY}";\n`, 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_legacy', 'index.html'), '<html>legacy</html>\n', 'utf-8');
// Outside file that must never leak through a symlink.
await fs.writeFile(path.join(OUTSIDE_DIR, 'secret.txt'), 'outside-marker-must-never-leak\n', 'utf-8');
await fs.symlink(path.join(OUTSIDE_DIR, 'secret.txt'), path.join(TMP_DIR, 'projects', 'session_fb', 'notes.txt'));
await fs.symlink(OUTSIDE_DIR, path.join(TMP_DIR, 'projects', 'session_fb', 'leakdir'));
// Router + secrets pools for the M2 checks (fake values only).
await fs.writeFile(path.join(TMP_DIR, 'data', 'router-keys.json'), JSON.stringify([
  { id: 'rk-a', provider: 'gemini', key: 'fake-router-key-a', addedBy: PAIRING_A },
  { id: 'rk-b', provider: 'gemini', key: 'fake-router-key-b', addedBy: PAIRING_B },
  { id: 'rk-legacy', provider: 'groq', key: 'fake-router-key-legacy' },
]), 'utf-8');
await fs.writeFile(path.join(TMP_DIR, '.secrets.json'), JSON.stringify([
  { id: 'sk-a', provider: 'gemini', name: 'A key', apiKey: 'fake-secret-key-a', isActive: true, addedBy: PAIRING_A },
  { id: 'sk-b', provider: 'groq', name: 'B key', apiKey: 'fake-secret-key-b', isActive: true, addedBy: PAIRING_B },
  { id: 'sk-legacy', provider: 'groq', name: 'legacy key', apiKey: 'fake-secret-key-legacy', isActive: true },
]), 'utf-8');

// fetch stub for Octokit (GET https://api.github.com/user only).
const realFetch = globalThis.fetch;
globalThis.fetch = (input: unknown): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === 'https://api.github.com/user') {
    return Promise.resolve(
      new Response(
        JSON.stringify({ login: 'test-user', avatar_url: 'https://example.invalid/avatar.png' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
  }
  return Promise.reject(new Error(`Unexpected fetch in test: ${url}`));
};

const { setPairingRegistryFileForTests, registerPairing, adoptOwnerPairing, isOwnerPairing } = await import('../pairingRegistry.ts');
const { setSessionOwnersFileForTests, getSessionOwner, ownerMatches } = await import('../sessionOwnership.ts');
const { isSecretBasename } = await import('../secretDenyList.ts');
const { sanitizeRepoPath, collectProjectDir } = await import('../githubPush.ts');
const { listProviderKeys } = await import('../modelChain.ts');
const { listRouterKeys, isRouterKeyVisibleTo } = await import('../../router/keys.ts');
const { StreamingZipWriter } = await import('../streamZip.ts');
const { createJob } = await import('../jobs.ts');
const { maskSecretApiKey } = await import('../../../server.ts');
const { storeGitHubToken, readStoredGitHubToken, deleteStoredGitHubToken, setCloudHandleForTests } = await import('../githubAuth.ts');
const { tryClaimCookieStoreOwner, getCookieStoreOwner, releaseCookieStoreOwner, resetCookieStoreOwnersForTests } = await import('../browserWorker.ts');

// PAIRING_A registers first, so it is the owner pairing (first-pair-
// wins); PAIRING_B is a plain second pairing.
setPairingRegistryFileForTests(path.join(TMP_DIR, 'data', 'pairings.json'));
setSessionOwnersFileForTests(path.join(TMP_DIR, 'data', 'session-owners.json'));
setCloudHandleForTests(null);
registerPairing(PAIRING_A);
registerPairing(PAIRING_B);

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

async function routeSlice(route: string): Promise<string> {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  const at = src.indexOf(route);
  assert.ok(at > 0, `${route} must exist in server.ts`);
  const next = src.indexOf('app.', at + 10);
  return src.slice(at, next === -1 ? undefined : next);
}

function collectZipToBuffer(run: (zip: InstanceType<typeof StreamingZipWriter>) => Promise<void>): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const out = new Writable({
      write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk as Buffer)); cb(); },
    });
    out.on('error', reject);
    out.on('finish', () => { resolve(Buffer.concat(chunks)); });
    const zip = new StreamingZipWriter(out);
    run(zip).then(() => zip.finish()).then(() => { out.end(); }).catch(reject);
  });
}

// ---------------------------------------------------------------------------
// M1 — Firebase files never reach a GitHub push
// ---------------------------------------------------------------------------
await check('M1: collectProjectDir skips firebase.js + src/lib/firebase.ts', async () => {
  const { files, skipped } = await collectProjectDir(path.join(TMP_DIR, 'projects', 'session_fb'));
  const names = files.map((f) => f.repoPath);
  assert.strictEqual(names.includes('firebase.js'), false, 'firebase.js must not be collected');
  assert.strictEqual(names.includes('src/lib/firebase.ts'), false, 'src/lib/firebase.ts must not be collected');
  assert.ok(names.includes('index.html'), 'index.html must still be collected');
  assert.ok(names.includes('app.js'), 'app.js must still be collected');
  assert.ok(skipped.some((s) => s.startsWith('firebase.js')), 'firebase.js must be reported as skipped');
  assert.ok(skipped.some((s) => s.startsWith('src/lib/firebase.ts')), 'src/lib/firebase.ts must be reported as skipped');
  // The files stay on disk (still served at runtime) — only the push
  // excludes them.
  const firebaseStat = await fs.stat(path.join(TMP_DIR, 'projects', 'session_fb', 'firebase.js'));
  assert.ok(firebaseStat.isFile(), 'firebase.js must stay in the project dir');
});
await check('M-s09: collectProjectDir 500-file cap records the unpushed remainder', async () => {
  const dir = path.join(TMP_DIR, 'projects', 'session_cap');
  await fs.mkdir(dir, { recursive: true });
  for (let i = 0; i < 505; i++) {
    await fs.writeFile(path.join(dir, `page-${String(i).padStart(3, '0')}.html`), `<html>page ${i}</html>\n`, 'utf-8');
  }
  const { files, skipped } = await collectProjectDir(dir);
  assert.strictEqual(files.length, 500, 'the cap still holds at 500 files');
  assert.strictEqual(skipped.length, 1, 'the drop must be reported, not silent');
  assert.ok(
    /over 500-file cap — 5 more file\(s\) not pushed/.test(skipped[0]),
    `cap entry must name the remainder: ${skipped[0]}`,
  );
});
await check('M1: sanitizeRepoPath blocks Firebase + secret stores, allows ordinary files', () => {
  assert.strictEqual(sanitizeRepoPath('firebase.js'), null);
  assert.strictEqual(sanitizeRepoPath('src/lib/firebase.ts'), null);
  assert.strictEqual(sanitizeRepoPath('projects/x/router-keys.json'), null, 'router-keys.json must never be pushed');
  assert.strictEqual(sanitizeRepoPath('index.html'), 'index.html');
  assert.strictEqual(sanitizeRepoPath('app.js'), 'app.js');
  // Pass3 (annotated pin): firebase-config.* is archive-excluded too
  // — it carries the plaintext Firebase apiKey exactly like
  // firebase.ts, so it must never reach a pushed repo either.
  assert.strictEqual(sanitizeRepoPath('src/lib/firebase-config.ts'), null, 'firebase-config carries the apiKey and is excluded');
  assert.strictEqual(sanitizeRepoPath('src/lib/app-config.ts'), 'src/lib/app-config.ts', 'an ordinary config file is allowed');
});

// ---------------------------------------------------------------------------
// M2 — key USE is scoped by owner (env shared, JSON stores by addedBy)
// ---------------------------------------------------------------------------
await check('M2: isRouterKeyVisibleTo lets owner pairings use unstamped (legacy) keys', () => {
  assert.strictEqual(isOwnerPairing(PAIRING_A), true, 'first-registered pairing is the owner');
  assert.strictEqual(isOwnerPairing(PAIRING_B), false);
  assert.strictEqual(isRouterKeyVisibleTo({ id: 'x', source: 'dashboard', addedBy: null }, PAIRING_A), true, 'owner pairing reaches legacy keys');
  assert.strictEqual(isRouterKeyVisibleTo({ id: 'x', source: 'dashboard', addedBy: null }, PAIRING_B), false, 'non-owner pairing never reaches legacy keys');
  assert.strictEqual(isRouterKeyVisibleTo({ id: 'x', source: 'dashboard', addedBy: null }, 'legacy'), false, 'B02-H1: bare legacy owns nothing');
  assert.strictEqual(isRouterKeyVisibleTo({ id: 'x', source: 'dashboard', addedBy: PAIRING_A }, PAIRING_B), false);
  assert.strictEqual(isRouterKeyVisibleTo({ id: 'x', source: 'dashboard', addedBy: PAIRING_A }, 'legacy'), false, 'legacy does not reach another pairing’s key');
  assert.strictEqual(isRouterKeyVisibleTo({ id: 'x', source: 'env', addedBy: null }, PAIRING_B), false, 'env keys owner-only');
  assert.strictEqual(isRouterKeyVisibleTo({ id: 'x', source: 'env', addedBy: null }, PAIRING_A), true, 'owner pairing sees env keys');
});
await check('M2: listProviderKeys scopes the JSON stores by owner', async () => {
  const bGemini = await listProviderKeys('gemini', PAIRING_B);
  assert.strictEqual(bGemini.includes(FAKE_ENV_GEMINI), false, 'env key not shared with B');
  assert.ok(bGemini.includes('fake-router-key-b'), 'B sees its own router key');
  assert.strictEqual(bGemini.includes('fake-router-key-a'), false, 'B must not see A’s router key');
  assert.strictEqual(bGemini.includes('fake-secret-key-a'), false, 'B must not see A’s secrets key');
  const aGemini = await listProviderKeys('gemini', PAIRING_A);
  assert.ok(aGemini.includes('fake-router-key-a'), 'A sees its own router key');
  assert.ok(aGemini.includes('fake-secret-key-a'), 'A sees its own secrets key');
  assert.strictEqual(aGemini.includes('fake-router-key-b'), false, 'A must not see B’s router key');
  const aGroq = await listProviderKeys('groq', PAIRING_A);
  assert.ok(aGroq.includes(FAKE_ENV_GROQ), 'env key visible to owner A');
  assert.ok(aGroq.includes('fake-router-key-legacy'), 'owner A reaches the unstamped router key');
  assert.ok(aGroq.includes('fake-secret-key-legacy'), 'owner A reaches the unstamped secrets key');
  assert.strictEqual(aGroq.includes('fake-secret-key-b'), false, 'A must not see B’s secrets key');
  const bGroq = await listProviderKeys('groq', PAIRING_B);
  assert.ok(bGroq.includes('fake-secret-key-b'), 'B sees its own secrets key');
  assert.strictEqual(bGroq.includes('fake-router-key-legacy'), false, 'B must not see the unstamped router key');
  assert.strictEqual(bGroq.includes('fake-secret-key-legacy'), false, 'B must not see the unstamped secrets key');
  // R3 L1: the unscoped default is now FAIL-CLOSED (env-only) — a
  // caller that forgets its ownerKey must never spend another
  // pairing's keys. The whole pool needs the explicit { unfiltered:
  // true } flag, reserved for server-side catalog reads.
  const unfiltered = await listProviderKeys('gemini');
  assert.strictEqual(unfiltered.includes(FAKE_ENV_GEMINI), false, 'env key not handed out unscoped');
  assert.strictEqual(unfiltered.includes('fake-router-key-a'), false, 'unscoped read must not hand out A’s router key');
  assert.strictEqual(unfiltered.includes('fake-router-key-b'), false, 'unscoped read must not hand out B’s router key');
  const catalog = await listProviderKeys('gemini', undefined, { unfiltered: true });
  assert.ok(catalog.includes('fake-router-key-a') && catalog.includes('fake-router-key-b'), 'explicit { unfiltered: true } keeps the old whole-pool read for server-side callers');
});
await check('M2: listRouterKeys scopes selection by ownerKey', async () => {
  const bKeys = await listRouterKeys('gemini', { ownerKey: PAIRING_B });
  const bValues = new Set(bKeys.map((k) => k.key));
  assert.strictEqual(bValues.has(FAKE_ENV_GEMINI), false, 'env key not selectable for B');
  assert.ok(bValues.has('fake-router-key-b'), 'B selects its own key');
  assert.strictEqual(bValues.has('fake-router-key-a'), false, 'B must not select A’s key');
  assert.strictEqual(bValues.has('fake-secret-key-a'), false, 'B must not select A’s secrets key');
  const aGroq = await listRouterKeys('groq', { ownerKey: PAIRING_A });
  const aValues = new Set(aGroq.map((k) => k.key));
  assert.ok(aValues.has('fake-router-key-legacy'), 'owner A selects the unstamped router key');
  assert.ok(aValues.has('fake-secret-key-legacy'), 'owner A selects the unstamped secrets key');
  assert.strictEqual(aValues.has('fake-secret-key-b'), false, 'A must not select B’s secrets key');
});
await check('M2: routeChatCompletion threads ownerKey into listRouterKeys', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server', 'router', 'index.ts'), 'utf-8');
  assert.ok(src.includes('ownerKey: req.ownerKey'), 'routeChatCompletion must pass req.ownerKey to listRouterKeys');
  // R2-P3-S23-L6: the gate also threads the per-turn pool cache (the
  // owner-filter arguments are unchanged and still pinned exactly).
  assert.ok(src.includes('hasAnyRouterKey(req.leaseHolder, req.ownerKey, req.googleSub, poolCache)'), 'the no-key gate must mirror the owner filter');
  const llm = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'llmClient.ts'), 'utf-8');
  assert.ok(llm.includes('ownerKey: opts.ownerKey'), 'chatOnce must forward ownerKey to the embedded router');
  const decision = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'decisionApi.ts'), 'utf-8');
  assert.ok(decision.includes('readGeminiKeyDescriptorsFromStores(opts.ownerKey'), 'decideWithGemini must scope its pool by ownerKey');
  const tts = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'voiceTts.ts'), 'utf-8');
  // R2-P2-S05-M4: speakText reads owner-scoped key DESCRIPTORS (each
  // key's own accounting namespace), scoped by ownerKey and, when
  // signed in, the caller's googleSub — never the unfiltered pool.
  assert.ok(
    tts.includes("listProviderKeyDescriptors('gemini', opts.ownerKey, { googleSub: opts.googleSub })"),
    'speakText must scope its pool by ownerKey + googleSub',
  );
  assert.ok(
    tts.includes("listProviderKeyDescriptors('gemini', opts.ownerKey)"),
    'speakText signed-out path must still scope its pool by ownerKey',
  );
  assert.ok(!tts.includes('unfiltered'), 'speakText must never read the unfiltered pool');
  assert.ok(tts.includes('speakText(text, { voice, ownerKey, googleSub, signal: disconnect.signal })'), 'handleVoiceSpeak must pass the caller ownerKey + googleSub');
  assert.ok(tts.includes('speakText(text, { voice, ownerKey, signal: disconnect.signal })'), 'handleVoiceSpeak signed-out path must pass the caller ownerKey');
  const live = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'voiceLive.ts'), 'utf-8');
  assert.ok(live.includes('readGeminiKeysFromStores(this.ownerKey)'), 'VoiceLiveSession must list its own owner’s keys');
});
await check('M2: transcribe scopes its Groq list by owner', async () => {
  const slice = await routeSlice("app.post('/api/voice/transcribe'");
  // R2-P2-S05-M4: transcribe no longer hand-filters the secrets pool
  // in the route — it reads owner-scoped key descriptors, and the
  // visibility filter lives in readProviderKeyDescriptorsFromStores
  // (isStoreKeyVisibleToOwner over dashboard + secrets entries).
  assert.ok(
    slice.includes('const owner = ownerKeyForPairing(resolvePairingId(req));'),
    'transcribe must derive the owner from the caller pairing',
  );
  assert.ok(
    slice.includes("listProviderKeyDescriptors('groq', owner, { googleSub })"),
    'transcribe must read Groq keys scoped by owner + googleSub',
  );
  assert.ok(!slice.includes('unfiltered'), 'transcribe must never read the unfiltered pool');
  const mc = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'modelChain.ts'), 'utf-8');
  assert.ok(
    mc.includes('isStoreKeyVisibleToOwner(typeof s.addedBy'),
    'the descriptor reader must visibility-filter dashboard/secrets keys by owner',
  );
  assert.ok(mc.includes("source: 'secrets'"), 'the filter must cover the secrets pool');
});

// R2 N3/N4 (R1 M2 residuals — the two execution paths R1 never
// threaded): the Antigravity coder and the intent-gate Decision call
// drew the unfiltered pool. Functional coverage lives in
// test-r2-security-fixes.ts; these source checks pin the threading.
// 2026-12-06 (4f59430): both paths now thread googleSub (the caller's
// Firebase uid) alongside ownerKey, so the pool is the caller's own
// Firestore pool keys (+ shared env keys). Isolation still holds —
// listRouterKeys reads pool keys only when googleSub is set and every
// non-env key must pass isRouterKeyVisibleTo(k, ownerKey, googleSub)
// (server/router/keys.ts); the Decision call draws env + ownerKey-
// filtered JSON-store keys only (readGeminiKeysFromStores, no googleSub
// → no pool keys at all). The assertions below pin the current
// ownerKey + googleSub threading, not the pre-4f59430 spelling.
await check('M2: Antigravity coder scopes its Gemini list by owner', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'antigravityCoder.ts'), 'utf-8');
  assert.ok(src.includes('listRouterKeys("gemini", { leaseHolder: holder, ownerKey, googleSub: deps.googleSub ?? undefined })'), 'the Antigravity key list must pass ownerKey and googleSub to listRouterKeys');
  const pb = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'parallelBuild.ts'), 'utf-8');
  assert.ok(pb.includes('antigravityCoderFn({ ownerKey: runOwnerKey, googleSub: runGoogleSub })'), 'runParallelCoders must pass its owner key and Google uid to the Antigravity coder');
});
await check('M2: intent-gate Decision call scopes its pool by owner', async () => {
  const gate = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'intentGate.ts'), 'utf-8');
  assert.ok(gate.includes('return classifyWithFastModel(prompt, ownerKey, googleSub)'), 'decideIntent must forward ownerKey and googleSub to the fast-model classifier');
  const orch = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'apiOrchestrator.ts'), 'utf-8');
  assert.ok(orch.includes('decideIntent(initialLastMessage, history, midTaskState, turnOwnerKey, turnGoogleSub)'), 'the chat-turn path must pass the caller’s owner key and Google uid to decideIntent');
});

// ---------------------------------------------------------------------------
// M3 — ungated LLM/compute routes are owner-only
// ---------------------------------------------------------------------------
for (const route of [
  "app.post('/api/tools/scan-vulnerabilities'",
  "app.post('/api/tools/lazycodex'",
  "app.post('/api/tools/omo-coordinate'",
]) {
  await check(`M3: ${route} is owner-gated`, async () => {
    const slice = await routeSlice(route);
    assert.ok(slice.includes('isOwnerRequest(req)'), `${route} must check isOwnerRequest`);
  });
}
await check('M3: claw-doctor handler (GET+POST) is owner-gated', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  const at = src.indexOf('const clawDoctorHandler');
  assert.ok(at > 0);
  const slice = src.slice(at, src.indexOf('app.get', at));
  assert.ok(slice.includes('isOwnerRequest(req)'), 'claw-doctor must check isOwnerRequest');
});

// ---------------------------------------------------------------------------
// L1 — owner pairing reaches its own legacy-owned resources
// ---------------------------------------------------------------------------
await check('L1: ownerMatches lets an owner pairing use legacy-owned resources', () => {
  // session_legacy has stored data but no owner record — legacy-owned.
  assert.strictEqual(getSessionOwner('session_legacy'), 'legacy');
  assert.strictEqual(ownerMatches('legacy', PAIRING_A), true, 'owner pairing reaches legacy-owned data');
  assert.strictEqual(ownerMatches('legacy', PAIRING_B), false, 'non-owner pairing still cannot');
  assert.strictEqual(ownerMatches('legacy', 'legacy'), true);
  assert.strictEqual(ownerMatches(PAIRING_B, PAIRING_A), false);
});
for (const route of [
  "app.post('/api/projects/:id/clone'",
  "app.get('/api/projects/:id/versions'",
  "app.post('/api/projects/:id/versions/:v/restore'",
  "app.get('/api/deploy/:jobId'",
  "app.get('/api/jobs/:id'",
  "app.post('/api/jobs/:id/cancel'",
]) {
  await check(`L1: ${route} uses ownerMatches`, async () => {
    const slice = await routeSlice(route);
    assert.ok(slice.includes('ownerMatches('), `${route} must use ownerMatches, not strict !==`);
    assert.strictEqual(slice.includes('!== owner'), false, `${route} must not keep the strict comparison`);
  });
}
await check('L1: files/list uses ownerMatches for the projects filter', async () => {
  const slice = await routeSlice("app.get('/api/files/list'");
  assert.ok(slice.includes('ownerMatches(getSessionOwner(sessionId)'), 'files/list must use ownerMatches');
});

// ---------------------------------------------------------------------------
// L2 — deny-list covers the token + sqlite variants
// ---------------------------------------------------------------------------
await check('L2: isSecretBasename denies .server-auth-token / .nexus_local.db variants', () => {
  for (const p of [
    '.server-auth-token.corrupt-123',
    '.server-auth-token.tmp-1',
    'data/.server-auth-token.corrupt-1234567890',
    '.nexus_local.db-wal',
    '.nexus_local.db-journal',
    '.nexus_local.db-shm',
    '.nexus_local.db',
    '.server-auth-token',
  ]) {
    assert.strictEqual(isSecretBasename(p), true, `${p} must be denied`);
  }
  assert.strictEqual(isSecretBasename('index.html'), false);
  assert.strictEqual(isSecretBasename('app.js'), false);
});

// ---------------------------------------------------------------------------
// L3 — ZIP walkers + addFile never follow symlinks
// ---------------------------------------------------------------------------
await check('L3: addFile skips a symlink, adds the real file', async () => {
  const realPath = path.join(OUTSIDE_DIR, 'secret.txt');
  const linkPath = path.join(TMP_DIR, 'projects', 'session_fb', 'notes.txt');
  const buf = await collectZipToBuffer(async (zip) => {
    assert.strictEqual(await zip.addFile('notes.txt', linkPath), 'skipped-missing', 'symlink must be skipped, not followed');
    assert.strictEqual(await zip.addFile('real.txt', realPath), 'added');
  });
  const readBack = new AdmZip(buf);
  assert.deepStrictEqual(readBack.getEntries().map((e) => e.entryName), ['real.txt']);
  assert.strictEqual(readBack.readAsText('real.txt').includes('outside-marker-must-never-leak'), true);
});
await check('L3: both download walkers skip symlinks', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  const wholeRepo = src.indexOf("app.get('/api/project/download'");
  const perProject = src.indexOf("app.get('/api/projects/:id/download'");
  assert.ok(wholeRepo > 0 && perProject > 0);
  const wholeSlice = src.slice(wholeRepo, perProject);
  const perSlice = src.slice(perProject, src.indexOf("app.get('/api/projects/:id/files'", perProject));
  assert.ok(wholeSlice.includes('entry.isSymbolicLink()'), 'whole-repo walker must skip symlinks');
  assert.ok(perSlice.includes('entry.isSymbolicLink()'), 'per-project walker must skip symlinks');
});

// ---------------------------------------------------------------------------
// L4 — env keys are **** for non-owner pairings
// ---------------------------------------------------------------------------
await check('L4: maskSecretApiKey hides env keys from non-owners only', () => {
  const longKey = 'AIzaFakeEnvKeyForTest000000000000000000';
  assert.strictEqual(maskSecretApiKey(longKey, true, false), '****', 'env key for a non-owner is fully masked');
  assert.strictEqual(maskSecretApiKey(longKey, true, true), 'AIza...0000', 'env key for the owner keeps the 4+4 mask');
  assert.strictEqual(maskSecretApiKey(longKey, false, false), 'AIza...0000', 'a pairing’s own key keeps the 4+4 mask');
  assert.strictEqual(maskSecretApiKey('short', true, false), '****');
  assert.strictEqual(maskSecretApiKey('', true, true), '');
});
await check('L4: GET /api/secrets uses the mask for env keys', async () => {
  const slice = await routeSlice("app.get('/api/secrets'");
  assert.ok(slice.includes('maskSecretApiKey('), 'the secrets list must mask through maskSecretApiKey');
  // Pass3 (annotated pin): isOwnerPairing(owner), stricter than
  // isOwnerKey — a cookie-less legacy caller no longer unmasks env keys.
  assert.ok(slice.includes('isOwnerPairing(owner)'), 'the mask must depend on the caller being the owner pairing');
});

// ---------------------------------------------------------------------------
// L5 — github/sync runs the staged-secret check before the push
// ---------------------------------------------------------------------------
await check('L5: github/sync checks the staged index for secrets before pushing', async () => {
  const slice = await routeSlice("app.post('/api/github/sync'");
  assert.ok(slice.includes("diff', '--cached'"), 'sync must inspect the staged index like git-commit');
  assert.ok(slice.includes('isSecretBasename'), 'sync must refuse staged secret files');
  assert.ok(slice.includes("reset', '-q'"), 'sync must unstage refused files');
  assert.ok(slice.includes('Refusing to sync'), 'sync must refuse the push when a secret is staged');
});

// ---------------------------------------------------------------------------
// L6 — REMOVED (2026-12-06): the ?token= exposure note documented the
// checkVoiceLiveAuth gate (the paired-cookie / ?token= gate on the WS
// upgrade). The server-lock removal (7756bdc, user order 2026-12-05)
// deleted that gate and the server token with it, so there is no ?token=
// mechanism left to document — the check is obsolete, not skipped.

// ---------------------------------------------------------------------------
// L7 — models/refresh is owner-only
// ---------------------------------------------------------------------------
await check('L7: POST /api/models/refresh is owner-gated', async () => {
  const slice = await routeSlice("app.post('/api/models/refresh'");
  assert.ok(slice.includes('isOwnerRequest(req)'), 'models/refresh must check isOwnerRequest');
});

// ---------------------------------------------------------------------------
// L8 — unguessable job ids + jobs default session id
// ---------------------------------------------------------------------------
await check('L8: job ids are 128-bit random, not Date.now()+Math.random()', async () => {
  const jobA = await createJob('build a shop', 'session_x', PAIRING_A);
  const jobB = await createJob('build a blog', 'session_x', PAIRING_A);
  assert.match(jobA.id, /^job_[0-9a-f]{32}$/, `job id must be job_<32 hex>, got ${jobA.id}`);
  assert.match(jobB.id, /^job_[0-9a-f]{32}$/);
  assert.notStrictEqual(jobA.id, jobB.id, 'two jobs must never share an id');
});
await check('L8: POST /api/jobs defaults to newSessionId()', async () => {
  const slice = await routeSlice("app.post('/api/jobs'");
  assert.ok(slice.includes('newSessionId()'), 'the jobs default session id must be newSessionId()');
  assert.strictEqual(slice.includes('session_${String(Date.now())}'), false, 'no enumerable Date.now() session id may remain');
});

// ---------------------------------------------------------------------------
// L9 — revoke deletes the stored GitHub token + releases cookie claims
// ---------------------------------------------------------------------------
await check('L9: revoke deletes the stored GitHub token (functional)', async () => {
  const token = 'ghp_r1testtoken00000000000000000000000000000001';
  await storeGitHubToken(token, 'pat', PAIRING_B);
  const stored = await readStoredGitHubToken(PAIRING_B);
  assert.ok(stored, 'the token must be stored first');
  assert.strictEqual(await deleteStoredGitHubToken(PAIRING_B), true, 'delete must report success');
  assert.strictEqual(await readStoredGitHubToken(PAIRING_B), null, 'no token may remain for the revoked pairing');
});
await check('L9: revoke releases the pairing’s cookie-store claims (functional)', () => {
  resetCookieStoreOwnersForTests();
  // Merge R1: the browser slice's R1 M4 makes first-claim owner-only,
  // so B must be an owner pairing before it can claim (same pattern as
  // test-r3-browser.ts). B is adopted here, after the earlier check
  // that pins B as a non-owner; the claim/release mechanics below are
  // what this check exercises, not first-claim permissions.
  adoptOwnerPairing(PAIRING_B);
  assert.strictEqual(tryClaimCookieStoreOwner('google', PAIRING_B), true, 'B claims the google store');
  assert.strictEqual(getCookieStoreOwner('google'), PAIRING_B);
  releaseCookieStoreOwner('google');
  assert.strictEqual(getCookieStoreOwner('google'), null, 'the claim must be released');
  assert.strictEqual(tryClaimCookieStoreOwner('google', PAIRING_A), true, 'another pairing can claim it afterwards');
});
await check('L9: the revoke handler deletes the token + releases claims', async () => {
  const slice = await routeSlice("app.post('/api/auth/pairings/:id/revoke'");
  assert.ok(slice.includes('deleteStoredGitHubToken(id)'), 'revoke must delete the stored GitHub token');
  assert.ok(slice.includes('releaseCookieStoreOwner(store)'), 'revoke must release the pairing’s cookie-store claims');
  assert.ok(slice.includes('getCookieStoreOwner(store)'), 'revoke must only release claims the pairing actually holds');
});

globalThis.fetch = realFetch;

if (failures.length > 0) {
  console.error(`r1-security-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r1-security-fixes: all ${String(checks)} checks passed`);
