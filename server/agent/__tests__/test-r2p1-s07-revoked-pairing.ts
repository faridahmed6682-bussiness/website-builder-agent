// R2-P1-S07 — pairing / sessions: revoked-pairing work stop (H1),
// owner-aware job list (M1), bounded first-touch hydrate (M2),
// unconditional pairing registration (L1), post-merge re-push from
// the pairing hydrate (L3, superseded by R2-P2-S07-H2). S07-L2 is covered by slice 06 — not here.
//
// Run: npx tsx server/agent/__tests__/test-r2p1-s07-revoked-pairing.ts
// Exit 0 on pass, non-zero on failure.
//
// H1 regression shape: the pump test FAILS on un-fixed code (the
// runner IS invoked for the revoked pairing's job and it finishes
// 'done') and PASSES after the fix (the runner is never invoked and
// the job fails as revoked). No live LLM / Firebase needed: the job
// runner is a stub, jobs.json + pairings.json land in a tmp cwd, and
// the hydrate bound is proven against a fake mirror whose load()
// never resolves.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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

// Fake pairing ids (test fixtures only — 32-hex, like real pairings).
const PAIR_OWNER = 'a'.repeat(32);
const PAIR_REVOKED = 'b'.repeat(32);
const PAIR_OTHER = 'c'.repeat(32);

// Isolated cwd: jobs.json lands in a tmp dir, never in the repo's data/.
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2p1-s07-'));
process.chdir(TMP_DIR);

const {
  registerPairing,
  revokePairing,
  isOwnerPairing,
  listPairings,
  isPairingRevoked,
  canOwnerCancelRevokedWork,
  setPairingRegistryFileForTests,
  setPairingRegistryMirrorForTests,
} = await import('../pairingRegistry.ts');
const { setSessionOwnersMirrorForTests, ensureSessionOwnersReady } = await import('../sessionOwnership.ts');
const { ensurePairingRegistryReady } = await import('../pairingRegistry.ts');
const { ownerKeyForPairing } = await import('../sessionOwnership.ts');
const {
  createJob,
  getJob,
  listJobs,
  cancelJobsForPairing,
  startJobWorker,
} = await import('../jobs.ts');
import type { CloudMirror } from '../cloudMirror.ts';

// No cloud mirror for the H1/M1 checks: the registry is file-backed
// and isPairingRevoked reads it synchronously.
setPairingRegistryFileForTests(path.join(TMP_DIR, 'pairings.json'));
setPairingRegistryMirrorForTests(null);
setSessionOwnersMirrorForTests(null);

registerPairing(PAIR_OWNER); // first registered = owner
registerPairing(PAIR_OTHER);
registerPairing(PAIR_REVOKED);
assert.ok(revokePairing(PAIR_REVOKED), 'revoking the test pairing must succeed');
assert.ok(isPairingRevoked(PAIR_REVOKED), 'the revoked pairing must read revoked');

async function waitForJobTerminal(id: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await getJob(id);
    if (job && (job.status === 'done' || job.status === 'failed')) return job.status;
    if (Date.now() >= deadline) throw new Error(`job ${id} did not settle within ${String(timeoutMs)}ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// --- H1: cancelJobsForPairing (the revoke handler's server-side stop)
// Holder object (not a bare let) so narrowing cannot collapse the
// release callback to null at the call site below.
const releaseHolder: { fn: (() => void) | null } = { fn: null };
const ranJobs: string[] = [];
startJobWorker(async (job) => {
  ranJobs.push(job.id);
  if (job.prompt.startsWith('slow:')) {
    await new Promise<void>((resolve) => { releaseHolder.fn = resolve; });
  }
  return { summary: 'ran' };
});

const slowJob = await createJob('slow: build the shop', 'session_slow', PAIR_OWNER);
const queuedJob = await createJob('queued: build the blog', 'session_queued', PAIR_OWNER);

await check('H1 setup: a working job and a queued job are in place for the cancel', async () => {
  // R2-P2-S29-L3: poll with a deadline instead of a fixed 300 ms
  // sleep — under suite load the pump pickup + loadJobs() file IO
  // can take longer, and the setup must fail on behaviour, not timing.
  const deadline = Date.now() + 5000;
  let slowStatus: string | undefined;
  let queuedStatus: string | undefined;
  for (;;) {
    slowStatus = (await getJob(slowJob.id))?.status;
    queuedStatus = (await getJob(queuedJob.id))?.status;
    if (slowStatus === 'working' && queuedStatus === 'queued') break;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.strictEqual(slowStatus, 'working', 'the slow job must be working before the cancel');
  assert.strictEqual(queuedStatus, 'queued', 'the second job must still be queued behind it');
});

await check('H1: cancelJobsForPairing fails queued jobs at once and flags working ones', async () => {
  const result = await cancelJobsForPairing(PAIR_OWNER);
  assert.deepStrictEqual(result.failed, [queuedJob.id], 'the queued job must be reported failed');
  assert.deepStrictEqual(result.working, [slowJob.id], 'the working job must be reported working');
  const queued = await getJob(queuedJob.id);
  assert.strictEqual(queued?.status, 'failed', 'the queued job must fail at once');
  assert.ok((queued?.error ?? '').includes('revoked'), `the queued failure must name the revoke, got: ${String(queued?.error)}`);
  const working = await getJob(slowJob.id);
  assert.strictEqual(working?.status, 'working', 'the working job stays working until its turn settles');
  assert.strictEqual(working?.cancelRequested, true, 'the working job must carry cancelRequested');
});

await check('H1: a cancel-flagged working job settles as cancelled, not done', async () => {
  const releaseWorking = releaseHolder.fn;
  assert.ok(releaseWorking, 'the slow job runner must be waiting on its release');
  releaseWorking();
  assert.strictEqual(await waitForJobTerminal(slowJob.id), 'failed', 'the flagged working job must settle failed, not done');
  const settled = await getJob(slowJob.id);
  assert.strictEqual(settled?.error, 'Cancelled by the user.', `the settled error must be the cancel text, got: ${String(settled?.error)}`);
  assert.strictEqual(settled?.summary, undefined, 'a cancelled job must carry no summary');
});

// --- H1: the pump never starts a revoked pairing's queued job
ranJobs.length = 0;
startJobWorker(async (job) => {
  ranJobs.push(job.id);
  return { summary: 'ran' };
});

await check('H1: the pump fails a revoked pairing\'s queued job without running it', async () => {
  const revokedJob = await createJob('revoked: build the shop', 'session_revoked', PAIR_REVOKED);
  assert.strictEqual(await waitForJobTerminal(revokedJob.id), 'failed', 'the revoked job must settle failed');
  assert.ok(!ranJobs.includes(revokedJob.id), 'the runner must never be invoked for a revoked pairing\'s job');
  const settled = await getJob(revokedJob.id);
  assert.ok((settled?.error ?? '').includes('revoked'), `the failure must name the revoke, got: ${String(settled?.error)}`);
});

await check('H1: a live pairing\'s job still runs through the pump', async () => {
  const liveJob = await createJob('live: build the shop', 'session_live', PAIR_OWNER);
  assert.strictEqual(await waitForJobTerminal(liveJob.id), 'done', 'the live job must finish done');
  assert.ok(ranJobs.includes(liveJob.id), 'the runner must be invoked for a live pairing\'s job');
});

// --- H1: owner override predicate for the two cancel routes
await check('H1: canOwnerCancelRevokedWork allows only an owner cancelling revoked work', () => {
  assert.strictEqual(canOwnerCancelRevokedWork(PAIR_OWNER, PAIR_REVOKED), true, 'an owner pairing may cancel a revoked pairing\'s work');
  assert.strictEqual(canOwnerCancelRevokedWork(PAIR_OWNER, PAIR_OTHER), false, 'an owner may not cancel a live pairing\'s work via the override');
  assert.strictEqual(canOwnerCancelRevokedWork(PAIR_OTHER, PAIR_REVOKED), false, 'a non-owner pairing may not cancel revoked work');
  assert.strictEqual(canOwnerCancelRevokedWork(null, PAIR_REVOKED), false, 'a cookie-less caller may not cancel revoked work');
  assert.strictEqual(canOwnerCancelRevokedWork(PAIR_OWNER, null), false, 'a legacy (unstamped) resource is not revoked work');
  assert.strictEqual(canOwnerCancelRevokedWork(PAIR_OWNER, 'legacy'), false, 'the legacy owner key is not a revoked pairing');
});

// --- M1: owner-aware job list
await check('M1: an owner pairing sees legacy jobs plus its own, not another pairing\'s', async () => {
  const legacyJob = await createJob('legacy: build', 'session_legacy', null);
  const ownerJob = await createJob('owner: build', 'session_owner', PAIR_OWNER);
  const otherJob = await createJob('other: build', 'session_other', PAIR_OTHER);
  await waitForJobTerminal(legacyJob.id);
  await waitForJobTerminal(ownerJob.id);
  await waitForJobTerminal(otherJob.id);
  const ownerIds = (await listJobs(PAIR_OWNER, ownerKeyForPairing(PAIR_OWNER))).map((j) => j.id);
  assert.ok(ownerIds.includes(legacyJob.id), 'the owner list must include the legacy job');
  assert.ok(ownerIds.includes(ownerJob.id), 'the owner list must include the owner\'s own job');
  assert.ok(!ownerIds.includes(otherJob.id), 'the owner list must not include another pairing\'s job');
  const otherIds = (await listJobs(PAIR_OTHER, ownerKeyForPairing(PAIR_OTHER))).map((j) => j.id);
  assert.ok(otherIds.includes(otherJob.id), 'a pairing must see its own job');
  assert.ok(!otherIds.includes(legacyJob.id), 'a non-owner pairing must not see a legacy job');
  assert.ok(!otherIds.includes(ownerJob.id), 'a pairing must not see another pairing\'s job');
  const legacyIds = (await listJobs(null, ownerKeyForPairing(null))).map((j) => j.id);
  assert.ok(legacyIds.includes(legacyJob.id), 'a legacy caller must see legacy jobs');
  // R2-P3-S16-M1: the owner pool is symmetric — a legacy caller
  // sees an owner pairing's job (same pool), never another
  // (non-owner) pairing's job.
  assert.ok(legacyIds.includes(ownerJob.id), 'a legacy caller must see an owner pairing\'s job (shared owner pool)');
  assert.ok(!legacyIds.includes(otherJob.id), 'a legacy caller must not see a non-owner pairing\'s job');
  const allIds = (await listJobs()).map((j) => j.id);
  assert.ok(allIds.includes(legacyJob.id) && allIds.includes(ownerJob.id) && allIds.includes(otherJob.id), 'an unfiltered list must return everything (boot-resume caller)');
});

// --- H1 / L1 / L3: static wiring (server.ts + apiOrchestrator.ts are
// not unit-importable standalone, so the seams are pinned by source)
const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');
const serverSrc = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
const orchestratorSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'apiOrchestrator.ts'), 'utf8');
const pairingSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'pairingRegistry.ts'), 'utf8');

await check('H1 static: runJobTurn refuses a revoked pairing before starting the turn', () => {
  const runJobTurn = serverSrc.slice(serverSrc.indexOf('async function runJobTurn'));
  assert.ok(runJobTurn.includes('isPairingRevoked(job.pairingId)'), 'runJobTurn must check isPairingRevoked before handleOrchestratedChat');
});

await check('H1 static: detached turns refuse a revoked pairing at start', () => {
  const start = orchestratorSrc.slice(orchestratorSrc.indexOf('export function startDetachedChatTurn'));
  assert.ok(start.includes('isPairingRevoked(req.pairingId)'), 'startDetachedChatTurn must check isPairingRevoked before handleOrchestratedChat');
});

await check('H1 static: boot resume skips checkpoints owned by a revoked pairing', () => {
  const resume = orchestratorSrc.slice(orchestratorSrc.indexOf('export async function resumeInterruptedChatTurns'));
  assert.ok(resume.includes('isPairingRevoked(cp.ownerKey)'), 'resumeInterruptedChatTurns must check isPairingRevoked on the checkpoint ownerKey');
});

await check('H1 static: the revoke handler stops the pairing\'s turns and jobs', () => {
  const revoke = serverSrc.slice(serverSrc.indexOf("app.post('/api/auth/pairings/:id/revoke'"));
  assert.ok(revoke.includes('cancelTurnsForOwner(revokedOwner)'), 'the revoke handler must cancel the pairing\'s turns');
  assert.ok(revoke.includes('cancelJobsForPairing(id)'), 'the revoke handler must cancel the pairing\'s jobs');
  assert.ok(revoke.includes('cancelJobTurn(jobId)'), 'the revoke handler must stop working jobs\' turn loops');
});

await check('H1 static: both cancel routes carry the owner override for revoked work', () => {
  const geminiCancel = serverSrc.slice(serverSrc.indexOf("app.post('/api/gemini/cancel'"));
  assert.ok(geminiCancel.includes('canOwnerCancelRevokedWork(callerPairingId, getSessionOwner(sessionId))'), 'POST /api/gemini/cancel must allow an owner to cancel a revoked pairing\'s turn');
  const jobCancel = serverSrc.slice(serverSrc.indexOf("app.post('/api/jobs/:id/cancel'"));
  assert.ok(jobCancel.includes('canOwnerCancelRevokedWork(callerPairingId, job.pairingId)'), 'POST /api/jobs/:id/cancel must allow an owner to cancel a revoked pairing\'s job');
});

await check('L1 static: sign-in and local-session register the pairing unconditionally', () => {
  assert.ok(!serverSrc.includes("if (getOwnerPairingIds().length > 0 || identity.role === 'admin')"), 'Google sign-in must not guard registerPairing behind owner-exists/admin');
  assert.ok(!serverSrc.includes('if (getOwnerPairingIds().length === 0) registerPairing(pairingId)'), 'local-session must not guard registerPairing behind no-owner-exists');
  assert.ok(serverSrc.includes('registerPairing(pairingId);'), 'local-session must still call registerPairing unconditionally');
  // Merge reconciliation: Google sign-in also registers
  // unconditionally, but the isOwner claim on an ownerless registry
  // is gated on the verified identity being an admin — a bare
  // registerPairing there would hand owner powers to a non-admin
  // first sign-in.
  // R2-P3-S06-M1: the claim additionally waits for a KNOWN registry.
  assert.ok(serverSrc.includes("registerPairing(pairingId, { claimOwnerIfNone: registryKnown && identity.role === 'admin' });"), 'Google sign-in must register unconditionally with the owner claim gated on admin + known registry');
});

await check('L1 merge reconciliation: claimOwnerIfNone:false registers without claiming owner; a later admin claim promotes', () => {
  // Fresh ownerless registry (the non-admin-first-sign-in case).
  setPairingRegistryFileForTests(path.join(TMP_DIR, 'pairings-claim.json'));
  setPairingRegistryMirrorForTests(null);
  const nonAdminFirst = 'd'.repeat(32);
  const nonAdminSecond = 'e'.repeat(32);
  registerPairing(nonAdminFirst, { claimOwnerIfNone: false });
  registerPairing(nonAdminSecond, { claimOwnerIfNone: false });
  assert.ok(listPairings().some((p) => p.id === nonAdminFirst), 'a non-admin first pairing must still be registered (visible/revocable/adoptable)');
  assert.strictEqual(isOwnerPairing(nonAdminFirst), false, 'a non-admin first registration must NOT claim owner powers');
  assert.strictEqual(isOwnerPairing(nonAdminSecond), false, 'a second non-admin registration must NOT claim owner powers either');
  // The same browser later signs in as admin: now it may claim.
  registerPairing(nonAdminFirst, { claimOwnerIfNone: true });
  assert.strictEqual(isOwnerPairing(nonAdminFirst), true, 'an admin claim on an ownerless registry must promote the existing record');
  // With a live owner present, a default registration claims nothing,
  // and claimOwnerIfNone:false never strips an existing owner flag.
  const lateJoiner = 'f'.repeat(32);
  registerPairing(lateJoiner);
  assert.strictEqual(isOwnerPairing(lateJoiner), false, 'a later registration must not claim owner while a live owner exists');
  registerPairing(nonAdminFirst, { claimOwnerIfNone: false });
  assert.strictEqual(isOwnerPairing(nonAdminFirst), true, 'claimOwnerIfNone:false must not strip an existing isOwner flag');
});

await check('L3/H2 static: the pairing hydrate merge branch re-pushes post-merge state once', () => {
  // R2-P2-S07-H2 supersedes the Pass 1 L3 no-push rule: the in-window
  // writes' own saves are dropped by the save gate, so without this
  // post-merge re-push a revoke in the hydrate window stayed file-only
  // and resurrected after redeploy. The push is of merged live state
  // (a superset of the cloud record just read), only on a successful
  // cloud read, and deletion tombstones are skipped during adoption.
  assert.ok(pairingSrc.includes('queueRegistryCloudSave(live, Date.now())'), 'the write-during-hydrate merge branch must re-push the post-merge state');
  assert.ok(pairingSrc.includes('registryDeletedBeforeHydrate.has(id)'), 'the merge must skip deletion-tombstoned ids');
});

// --- M2: a hung Firestore load bounds first-touch ensure*Ready
await check('M2: ensure*Ready returns within the hydrate bound when the cloud load hangs', async () => {
  const hungMirror: CloudMirror<Record<string, unknown>> = {
    load: () => new Promise(() => {}),
    save: () => Promise.resolve(),
  };
  setPairingRegistryMirrorForTests(hungMirror as never);
  setSessionOwnersMirrorForTests(hungMirror as never);
  const started = Date.now();
  // Self-bounding: on un-fixed code the ensures never return, so the
  // test-side race fails the check at 30 s instead of hanging the run.
  const finished = await Promise.race([
    Promise.all([ensurePairingRegistryReady(), ensureSessionOwnersReady()]).then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 30000)),
  ]);
  const elapsedMs = Date.now() - started;
  assert.ok(finished, `ensure*Ready must return even when the cloud load hangs (still pending after ${String(elapsedMs)}ms)`);
  assert.ok(elapsedMs >= 9000, `the bound must actually be awaited (elapsed ${String(elapsedMs)}ms, expected ~10000ms)`);
  assert.ok(elapsedMs < 20000, `the bound must return instead of hanging (elapsed ${String(elapsedMs)}ms)`);
  setPairingRegistryMirrorForTests(null);
  setSessionOwnersMirrorForTests(null);
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
