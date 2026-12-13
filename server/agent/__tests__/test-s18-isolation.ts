// Multi-user isolation highs (S18, bug-hunt round 2, 2026-12-02): before
// this wave, any paired browser could read/write another pairing's chats,
// projects, memory, keys, jobs, deploys and live browser sessions — the
// session id, chat id, project id and job id were all client-supplied
// with no ownership check, the secrets-pool save replaced the whole
// file (one POST with [] wiped every other pairing's keys), and the
// file-write / list-dir / move-file HTTP routes had no secret guard at
// all (file-read got one in the criticals fix).
//
// Every check below is a NEGATIVE CONTROL: pairing B must NOT reach
// pairing A's chat, project, memory, keys, job, deploy record or live
// session — each assertion FAILS on the old behaviour (no ownership
// check) and passes only with the fix.
//
// Run: npx tsx server/agent/__tests__/test-s18-isolation.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: all state lives in a temp cwd's data/ dir
// (chdir BEFORE importing — the agent modules resolve data paths at
// load), keys are fake values, the worker is unconfigured (live-tab cap
// is enforced site-side before any worker call), and Firestore is
// absent (durable-memory status runs in local mode).

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import AdmZip from 'adm-zip';

const PAIRING_A = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);

process.env.SERVER_AUTH_TOKEN = 'test-server-token-0123456789abcdef';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = '';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-s18-'));
process.chdir(TMP_DIR);

// Claim the sessions FIRST — like production, where the chat route
// claims a session on first use before any file exists for it. (A
// claim after the files exist is a no-op by design: sessions with
// stored data but no record belong to the legacy owner.)
const { claimSession, ensureSessionAccess, getSessionOwner, filterOwnedSessionIds, setSessionOwnersFileForTests } =
  await import('../sessionOwnership.ts');
setSessionOwnersFileForTests(path.join(TMP_DIR, 'data', 'session-owners.json'));
claimSession('session_a', PAIRING_A);
claimSession('session_b', PAIRING_B);

// --- Seed: two pairings' chats + projects, one legacy chat/project. ---
async function seedChat(id: string, title: string): Promise<void> {
  await fs.mkdir(path.join(TMP_DIR, 'data', 'chats'), { recursive: true });
  await fs.writeFile(
    path.join(TMP_DIR, 'data', 'chats', `${id}.json`),
    JSON.stringify({ id, title, createdAt: 1000, updatedAt: 2000, messages: [{ role: 'user', content: `hello from ${id}` }] }),
    'utf-8',
  );
  await fs.mkdir(path.join(TMP_DIR, 'projects', id), { recursive: true });
  await fs.writeFile(path.join(TMP_DIR, 'projects', id, 'index.html'), `<html><body>${id}</body></html>`, 'utf-8');
}
await seedChat('session_a', 'A shop');
await seedChat('session_b', 'B shop');
await seedChat('session_legacy', 'Legacy shop');
await fs.writeFile(path.join(TMP_DIR, 'data', 'memory.md'), '# Memory\n- legacy fact one\n- legacy fact two\n', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', `memory-${PAIRING_A}.md`), '# Memory\n- A fact one\n- A fact two\n', 'utf-8');
// Key material the backup must NEVER include.
await fs.writeFile(path.join(TMP_DIR, 'data', '.secrets.json'), JSON.stringify([{ id: 'k1', provider: 'gemini', apiKey: 'AIzaFakeSecretKeyValue0000000000000000' }]), 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', 'router-keys.json'), JSON.stringify([{ id: 'rk1', provider: 'gemini', key: 'AIzaFakeRouterKeyValue000000000000000' }]), 'utf-8');

const { readUserMemory, appendUserMemory, setUserMemory, listChats, listProjects, cloneProject, streamBackup } =
  await import('../memory.ts');
const { createJob, listJobs, getJob } = await import('../jobs.ts');
const { addRouterKey, removeRouterKey } = await import('../../router/keys.ts');
const { mergeSecretsSave } = await import('../apiOrchestrator.ts');
const { storeDeployServiceRecord, getDeployServiceRecord, deployServiceDocKey, startDeploy } =
  await import('../deployService.ts');
const { canAccessLiveSession, setLiveSessionOwnerForTests, resetLiveSessionOwnersForTests, startLiveSession, isLiveTabCapError } =
  await import('../browserWorker.ts');
const { getStatus } = await import('../durableMemory.ts');
const { continueInSite, listCloudConversations, HandoffError } = await import('../handoff.ts');
const { isForbiddenToolFile, isForbiddenToolWritePath } = await import('../../../server.ts');

const failures: string[] = [];
let checks = 0;
function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  return Promise.resolve()
    .then(fn)
    .catch((err: unknown) => {
      failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    });
}

/**
 * L3 (audit slice 29): poll `cond` until true or the deadline passes,
 * throwing on timeout. Sibling files use 5–60 s deadlines for async
 * stage transitions (test-r2-deploy.ts waitForDeployTerminal 60 s;
 * test-voice-live.ts waitFor 5 s) — a 1 s bound flakes under load.
 */
async function waitFor(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ---------------------------------------------------------------------------
// H1 — chat/session ownership (the registry all route checks use).
// ---------------------------------------------------------------------------
await check('H1: A owns session_a', () => {
  assert.strictEqual(getSessionOwner('session_a'), PAIRING_A);
});
await check('H1: B cannot access A\'s session', () => {
  assert.strictEqual(ensureSessionAccess('session_a', PAIRING_B), false);
});
await check('H1: legacy cannot access A\'s session', () => {
  assert.strictEqual(ensureSessionAccess('session_a', 'legacy'), false);
});
await check('H1: A can access its own session', () => {
  assert.strictEqual(ensureSessionAccess('session_a', PAIRING_A), true);
});
await check('H1: unclaimed session with data belongs to legacy, not B', () => {
  assert.strictEqual(ensureSessionAccess('session_legacy', PAIRING_B), false);
  assert.strictEqual(ensureSessionAccess('session_legacy', 'legacy'), true);
});
await check('H1: brand-new session is first-use-claimed by B', () => {
  assert.strictEqual(ensureSessionAccess('session_fresh_b', PAIRING_B), true);
  assert.strictEqual(getSessionOwner('session_fresh_b'), PAIRING_B);
  assert.strictEqual(ensureSessionAccess('session_fresh_b', PAIRING_A), false);
});
await check('H1: filterOwnedSessionIds keeps only the caller\'s ids', () => {
  const owned = filterOwnedSessionIds(['session_a', 'session_b', 'session_legacy'], PAIRING_A);
  assert.deepStrictEqual(owned, ['session_a']);
});
await check('H1: registry persisted to disk', async () => {
  const raw = await fs.readFile(path.join(TMP_DIR, 'data', 'session-owners.json'), 'utf-8');
  const saved = JSON.parse(raw) as Record<string, { owner: string; createdAt: number }>;
  assert.strictEqual(saved.session_a.owner, PAIRING_A);
  assert.strictEqual(saved.session_b.owner, PAIRING_B);
});

// ---------------------------------------------------------------------------
// H3 — per-pairing durable memory (local files).
// ---------------------------------------------------------------------------
await check('H3: A reads only A\'s memory file', async () => {
  const mem = await readUserMemory(PAIRING_A);
  assert.ok(mem.includes('A fact one'), 'A memory must contain A facts');
  assert.ok(!mem.includes('legacy fact one'), 'A memory must NOT contain legacy facts');
});
await check('H3: legacy reads only the legacy memory file', async () => {
  const mem = await readUserMemory('legacy');
  assert.ok(mem.includes('legacy fact one'));
  assert.ok(!mem.includes('A fact one'));
});
await check('H3: A appending a fact lands in A\'s file only', async () => {
  await appendUserMemory('A secret project idea', PAIRING_A);
  const aFile = await fs.readFile(path.join(TMP_DIR, 'data', `memory-${PAIRING_A}.md`), 'utf-8');
  const legacyFile = await fs.readFile(path.join(TMP_DIR, 'data', 'memory.md'), 'utf-8');
  assert.ok(aFile.includes('A secret project idea'));
  assert.ok(!legacyFile.includes('A secret project idea'));
});
await check('H3: B replacing memory replaces only B\'s file', async () => {
  await setUserMemory('- B only memory', PAIRING_B);
  const bFile = await fs.readFile(path.join(TMP_DIR, 'data', `memory-${PAIRING_B}.md`), 'utf-8');
  const aFile = await fs.readFile(path.join(TMP_DIR, 'data', `memory-${PAIRING_A}.md`), 'utf-8');
  assert.ok(bFile.includes('B only memory'));
  assert.ok(!aFile.includes('B only memory'));
});
await check('H3: status counts are the caller\'s own (local mode)', async () => {
  const a = await getStatus(PAIRING_A);
  assert.strictEqual(a.counts.facts, 3, `A facts should be 3 (2 seeded + 1 appended), got ${String(a.counts.facts)}`);
  assert.strictEqual(a.counts.conversations, 1, 'A has exactly 1 chat');
  const legacy = await getStatus('legacy');
  assert.strictEqual(legacy.counts.facts, 2, 'legacy facts should be 2');
  assert.strictEqual(legacy.counts.conversations, 1, 'legacy has exactly 1 chat');
  const b = await getStatus(PAIRING_B);
  assert.strictEqual(b.counts.facts, 1, 'B facts should be 1 (setUserMemory wrote 1 line)');
  assert.strictEqual(b.counts.conversations, 1, 'B has exactly 1 chat');
});

// ---------------------------------------------------------------------------
// H1/H5 — chats + projects listing, clone, backup.
// ---------------------------------------------------------------------------
await check('H1: listChats(A) shows only A\'s chats', async () => {
  const chats = await listChats(PAIRING_A);
  assert.deepStrictEqual(chats.map((c) => c.id), ['session_a']);
});
await check('H1: listChats(legacy) shows only the legacy chat', async () => {
  const chats = await listChats('legacy');
  assert.deepStrictEqual(chats.map((c) => c.id), ['session_legacy']);
});
await check('H5: listProjects(B) shows only B\'s projects', async () => {
  const projects = await listProjects(PAIRING_B);
  assert.deepStrictEqual(projects.map((p) => p.sessionId), ['session_b']);
});
await check('H5: clone claims the copy for the cloning pairing', async () => {
  const cloned = await cloneProject('session_a', PAIRING_A);
  assert.ok(cloned, 'clone must succeed for the owner');
  assert.strictEqual(getSessionOwner(cloned.sessionId), PAIRING_A);
  assert.strictEqual(ensureSessionAccess(cloned.sessionId, PAIRING_B), false);
});
await check('H5: backup(A) contains only A\'s data and no key material', async () => {
  // R3 MEMORY M1: exportBackup (whole archive as a Buffer) is gone —
  // the backup now streams. Collect the stream into a Buffer here so
  // the same assertions run against the streamed archive.
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, cb: (err?: Error) => void) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  await streamBackup(sink, PAIRING_A);
  const buf = Buffer.concat(chunks);
  const zip = new AdmZip(buf);
  const names = zip.getEntries().map((e) => e.entryName);
  assert.ok(names.some((n) => n.includes('session_a')), `backup must include A's project, got: ${names.join(', ')}`);
  assert.ok(!names.some((n) => n.includes('session_b')), 'backup must NOT include B\'s project');
  assert.ok(!names.some((n) => n.includes('session_legacy')), 'backup must NOT include the legacy project');
  assert.ok(!names.some((n) => n.endsWith('.secrets.json')), 'backup must NOT include .secrets.json');
  assert.ok(!names.some((n) => n.endsWith('router-keys.json')), 'backup must NOT include router-keys.json');
});

// ---------------------------------------------------------------------------
// H7 — secrets pool: merge-not-replace + router-key delete tri-state.
// ---------------------------------------------------------------------------
type KeyCfg = { id: string; provider: 'gemini' | 'groq' | 'openrouter'; name: string; apiKey: string; model: string; isActive: boolean; rpmLimit: number; addedBy?: string | null };
const keyA: KeyCfg = { id: 'key-a', provider: 'gemini', name: 'A key', apiKey: 'AIzaFakeA000000000000000000000000', model: '', isActive: true, rpmLimit: 0, addedBy: PAIRING_A };
const keyB: KeyCfg = { id: 'key-b', provider: 'gemini', name: 'B key', apiKey: 'AIzaFakeB000000000000000000000000', model: '', isActive: true, rpmLimit: 0, addedBy: PAIRING_B };
const keyLegacy: KeyCfg = { id: 'key-legacy', provider: 'gemini', name: 'Legacy key', apiKey: 'AIzaFakeL000000000000000000000000', model: '', isActive: true, rpmLimit: 0, addedBy: null };
const keyEnv: KeyCfg = { id: 'env-gemini-1', provider: 'gemini', name: 'Env key', apiKey: 'AIzaFakeE000000000000000000000000', model: '', isActive: true, rpmLimit: 0 };

await check('H7: B\'s empty save does NOT wipe A\'s keys (the [] wipe)', () => {
  // An empty save deletes-via-omission only the CALLER's own keys (B's);
  // every other pairing's key + env keys survive. On the old behaviour
  // (replace the whole file) this wiped everything.
  const merged = mergeSecretsSave([keyA, keyB, keyLegacy, keyEnv], [], PAIRING_B);
  assert.ok(merged, 'merge must not be null for an empty save');
  assert.deepStrictEqual(merged.map((k) => k.id).sort(), ['env-gemini-1', 'key-a', 'key-legacy']);
});
await check('H7: B saving only its own keys keeps A\'s keys', () => {
  const merged = mergeSecretsSave([keyA, keyB, keyLegacy, keyEnv], [keyB], PAIRING_B);
  assert.ok(merged);
  assert.deepStrictEqual(merged.map((k) => k.id).sort(), ['env-gemini-1', 'key-a', 'key-b', 'key-legacy']);
});
await check('H7: B deleting its own key via omission works, A\'s key survives', () => {
  // B posts a DIFFERENT own key (not key-b): key-b is dropped by
  // omission, key-a is untouched.
  const otherB: KeyCfg = { id: 'key-b2', provider: 'groq', name: 'B other', apiKey: 'gsk_fakeB2000000000000000000000000', model: '', isActive: true, rpmLimit: 0, addedBy: PAIRING_B };
  const merged = mergeSecretsSave([keyA, keyB, keyLegacy, keyEnv], [otherB], PAIRING_B);
  assert.ok(merged);
  assert.ok(!merged.some((k) => k.id === 'key-b'), 'B\'s omitted key must be gone');
  assert.ok(merged.some((k) => k.id === 'key-a'), 'A key must survive B\'s save');
  assert.ok(merged.some((k) => k.id === 'key-b2'), 'B\'s posted key must be saved');
});
await check('H7: B touching A\'s key id is forbidden (null)', () => {
  const tampered = { ...keyA, apiKey: 'AIzaFakeA000000000000000000000000', name: 'Hijacked' };
  assert.strictEqual(mergeSecretsSave([keyA, keyB], [tampered], PAIRING_B), null);
});
await check('H7: legacy touching B\'s key id is forbidden too', () => {
  const tampered = { ...keyB, name: 'Hijacked by legacy' };
  assert.strictEqual(mergeSecretsSave([keyA, keyB], [tampered], 'legacy'), null);
});
await check('H7: legacy saving its own keys keeps other pairings\' keys', () => {
  const merged = mergeSecretsSave([keyA, keyB, keyLegacy, keyEnv], [keyLegacy], 'legacy');
  assert.ok(merged);
  assert.deepStrictEqual(merged.map((k) => k.id).sort(), ['env-gemini-1', 'key-a', 'key-b', 'key-legacy']);
});
await check('H7: a key B adds is stamped with B', () => {
  const fresh: KeyCfg = { id: '', provider: 'groq', name: 'B new', apiKey: 'gsk_fakeB000000000000000000000000', model: '', isActive: true, rpmLimit: 0 };
  const merged = mergeSecretsSave([keyA], [fresh], PAIRING_B);
  assert.ok(merged);
  const added = merged.find((k) => k.provider === 'groq');
  assert.ok(added && added.addedBy === PAIRING_B, 'new key must be stamped with the adder');
  assert.ok(added.id, 'new key must get a minted id');
  assert.ok(merged.some((k) => k.id === 'key-a'), 'A key must survive');
});

await check('H7: router key added by A cannot be deleted by B', async () => {
  const { id } = await addRouterKey('gemini', 'AIzaFakeRouterA000000000000000000', undefined, PAIRING_A);
  assert.strictEqual(await removeRouterKey(id, PAIRING_B), 'forbidden');
  assert.strictEqual(await removeRouterKey(id, PAIRING_A), 'ok');
  assert.strictEqual(await removeRouterKey(id, PAIRING_A), 'not-found');
});
await check('H7: pre-stamp router key belongs to legacy (B forbidden, legacy ok)', async () => {
  // router-keys.json was seeded with rk1 before any keys.ts call, so it
  // loaded as a pre-stamp (addedBy null) key.
  assert.strictEqual(await removeRouterKey('rk1', PAIRING_B), 'forbidden');
  assert.strictEqual(await removeRouterKey('rk1', null), 'ok');
});

// ---------------------------------------------------------------------------
// H9 — jobs are stamped + filtered by pairing.
// ---------------------------------------------------------------------------
await check('H9: listJobs shows each pairing only its own jobs', async () => {
  const jobA = await createJob('build A shop', 'session_a', PAIRING_A);
  const jobB = await createJob('build B shop', 'session_b', PAIRING_B);
  await createJob('build legacy shop', 'session_legacy', null);
  assert.deepStrictEqual((await listJobs(PAIRING_A)).map((j) => j.id), [jobA.id]);
  assert.deepStrictEqual((await listJobs(PAIRING_B)).map((j) => j.id), [jobB.id]);
  const legacyJobs = await listJobs(null);
  assert.strictEqual(legacyJobs.length, 1);
  assert.strictEqual((await getJob(jobA.id))?.pairingId, PAIRING_A);
  assert.strictEqual((await getJob(jobB.id))?.pairingId, PAIRING_B);
});

// ---------------------------------------------------------------------------
// H6 — deploy service records are keyed by (pairing, repo, branch).
// ---------------------------------------------------------------------------
await check('H6: deploy doc keys differ per pairing', () => {
  const a = deployServiceDocKey('user-a/repo-a', 'main', PAIRING_A);
  const b = deployServiceDocKey('user-a/repo-a', 'main', PAIRING_B);
  const legacy = deployServiceDocKey('user-a/repo-a', 'main', null);
  assert.notStrictEqual(a, b);
  assert.notStrictEqual(a, legacy);
  assert.notStrictEqual(b, legacy);
});
await check('H6: B cannot read A\'s stored deploy service record', async () => {
  const now = Date.now();
  await storeDeployServiceRecord({ serviceId: 'srv-a', repo: 'user-a/repo-a', branch: 'main', pairingId: PAIRING_A, createdAtMs: now, updatedAtMs: now, schemaVersion: 1 });
  const asA = await getDeployServiceRecord('user-a/repo-a', 'main', PAIRING_A);
  assert.ok(asA && asA.serviceId === 'srv-a');
  assert.strictEqual(await getDeployServiceRecord('user-a/repo-a', 'main', PAIRING_B), null);
  assert.strictEqual(await getDeployServiceRecord('user-a/repo-a', 'main', null), null);
});
await check('H6: legacy record is visible to legacy only', async () => {
  const now = Date.now();
  await storeDeployServiceRecord({ serviceId: 'srv-legacy', repo: 'owner/repo-legacy', branch: 'main', pairingId: null, createdAtMs: now, updatedAtMs: now, schemaVersion: 1 });
  const asLegacy = await getDeployServiceRecord('owner/repo-legacy', 'main', null);
  assert.ok(asLegacy && asLegacy.serviceId === 'srv-legacy');
  assert.strictEqual(await getDeployServiceRecord('owner/repo-legacy', 'main', PAIRING_A), null);
});
await check('H6: deploy with no session refuses (no shared-root fallback)', async () => {
  // startDeploy resolves with the job; the failure lands on the job
  // itself (stage 'error') — wait up to 5 s for the terminal stage
  // (L3: the old 50x20 ms poll gave the async deploy path 1 s max,
  // a false failure under load).
  const job = await startDeploy({ repo: 'owner/repo-legacy' });
  await waitFor(() => job.stage === 'error' || job.stage === 'setup-needed', 5000, 'deploy job to reach a terminal stage');
  assert.strictEqual(job.stage, 'error', `deploy without a session must end in error, got ${job.stage}`);
  assert.ok((job.error || '').includes('No built project found yet'), `unexpected deploy error: ${job.error || job.message}`);
});

// ---------------------------------------------------------------------------
// H8 — live browser sessions: owner map + per-pairing tab cap.
// ---------------------------------------------------------------------------
await check('H8: only the opener may access a live session', () => {
  resetLiveSessionOwnersForTests();
  setLiveSessionOwnerForTests('live-a1', PAIRING_A);
  assert.strictEqual(canAccessLiveSession('live-a1', PAIRING_A), true);
  assert.strictEqual(canAccessLiveSession('live-a1', PAIRING_B), false);
  assert.strictEqual(canAccessLiveSession('live-a1', 'legacy'), false);
});
await check('H8: untracked session belongs to legacy only', () => {
  assert.strictEqual(canAccessLiveSession('live-unknown', 'legacy'), true);
  assert.strictEqual(canAccessLiveSession('live-unknown', PAIRING_B), false);
});
await check('H8: second pairing is capped at 2 live tabs', async () => {
  resetLiveSessionOwnersForTests();
  setLiveSessionOwnerForTests('live-b1', PAIRING_B);
  setLiveSessionOwnerForTests('live-b2', PAIRING_B);
  await assert.rejects(startLiveSession('https://example.com', PAIRING_B), (err: unknown) => {
    assert.ok(err instanceof Error && isLiveTabCapError(err), `expected a live-tab cap error, got: ${err instanceof Error ? err.message : String(err)}`);
    assert.ok(err instanceof Error && /2 open tabs/.test(err.message), 'cap message must name the 2-tab cap');
    return true;
  });
});
await check('H8: legacy (cookie-less) is capped at 2 live tabs (A28-H3)', async () => {
  resetLiveSessionOwnersForTests();
  for (let i = 1; i <= 2; i++) setLiveSessionOwnerForTests(`live-leg-${String(i)}`, 'legacy');
  await assert.rejects(startLiveSession('https://example.com', 'legacy'), /2 open tabs/);
  resetLiveSessionOwnersForTests();
});

// ---------------------------------------------------------------------------
// H4 — handoff: cloud conversations are the owner's only.
// ---------------------------------------------------------------------------
await check('H4: continueInSite as a second pairing is a 403', async () => {
  await assert.rejects(
    continueInSite('some-cloud-id', undefined, PAIRING_B),
    (err: unknown) => err instanceof HandoffError && err.status === 403,
  );
});
await check('H4: handoff list shows B only B\'s local chats', async () => {
  const rows = await listCloudConversations(PAIRING_B);
  assert.deepStrictEqual(rows.map((r) => r.id), ['session_b']);
  const legacyRows = await listCloudConversations('legacy');
  assert.ok(legacyRows.some((r) => r.id === 'session_legacy'), 'legacy list must include the legacy chat');
  assert.ok(!legacyRows.some((r) => r.id === 'session_b'), 'legacy list must NOT include B\'s chat');
});

// ---------------------------------------------------------------------------
// File guards — write/edit/delete/move/list-dir deny-list (S18 wave).
// ---------------------------------------------------------------------------
await check('file guards: write-path denies secrets + protected repo files', () => {
  // Read-denied: key/token material (the R2-C1 file-read list).
  for (const p of [
    '.secrets.json',
    'data/router-keys.json',
    'data/.server-auth-token',
    `data/github-token-${PAIRING_A}.enc.json`,
    'data/github-enc-key',
    'google-services.json',
    'foo.pem',
    'cert.key',
  ]) {
    assert.strictEqual(isForbiddenToolFile(p), true, `${p} must be refused for read`);
    assert.strictEqual(isForbiddenToolWritePath(p), true, `${p} must be refused for write/edit/delete/move`);
  }
  // Write-denied only: the server's own code stays READABLE (the model
  // reads it) but must never be overwritten, deleted or moved away.
  // R2 C-1: the dependency manifest joins this list — it used to be
  // writable through file-write, which let any pairing rewrite the
  // "lint"/"build" scripts that lint-project/verify-build executed.
  // npm (via the owner-only install-package route) is the only writer.
  for (const p of ['server.ts', 'vite.config.ts', 'tsconfig.json', 'package.json', 'package-lock.json']) {
    assert.strictEqual(isForbiddenToolFile(p), false, `${p} must stay readable`);
    assert.strictEqual(isForbiddenToolWritePath(p), true, `${p} must be refused for write/edit/delete/move`);
  }
});
await check('file guards: ordinary project files stay writable', () => {
  for (const p of ['projects/session_a/index.html', 'src/App.tsx', 'data/memory.md']) {
    assert.strictEqual(isForbiddenToolWritePath(p), false, `${p} must stay writable`);
  }
});

if (failures.length > 0) {
  console.error(`s18-isolation: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`s18-isolation: all ${String(checks)} checks passed`);
// Modules imported for the checks (notably the server entrypoint) may
// leave timers/listeners behind — exit explicitly so the script ends.
process.exit(0);
