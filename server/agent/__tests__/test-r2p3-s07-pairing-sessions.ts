// R2-P3-S07 — pairing / sessions Pass 3 fixes: adopt must not delete a
// cloud-only pairing (H1), absence-dependent writes in the hydrate
// window reconcile against the cloud record instead of overwriting it
// (H2), background work waits for / fails closed on the hydrate (H3),
// revoked sign-in reaches its fresh-pairing recovery (M1), revoke /
// unpair cancel work before flushing (M2), cookie-claim + live-owner
// hydrates are shared and mark themselves hydrated (M3), validators
// keep ownerRelinquished / workerUrl (M4), WS upgrades hydrate before
// the revocation read (M5), live-owner flush waits for the hydrate
// (L1), cap prune skips referenced pairings (L2).
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s07-pairing-sessions.ts

import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CloudMirror } from '../cloudMirror.ts';

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

const OWNER = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const VICTIM = 'c'.repeat(32);
const CLOUD_ONLY = 'd'.repeat(32);

const TMP_DIR = await fsp.mkdtemp(path.join(os.tmpdir(), 'wba-r2p3-s07-'));
process.chdir(TMP_DIR);

const pairing = await import('../pairingRegistry.ts');
const sessionOwners = await import('../sessionOwnership.ts');
const browser = await import('../browserWorker.ts');
const durable = await import('../durableRegistries.ts');
const { saveGatedMirror } = durable;

/** Deferred-load fake cloud behind the real save gate (same shape as
 * the Pass 2 suite): load() hangs until release(), save() records. */
function deferredGatedMirror<T>() {
  let resolveLoad!: (snap: { updatedAtMs: number; data: T } | null) => void;
  const fake = {
    store: null as { updatedAtMs: number; data: T } | null,
    saves: 0,
    loads: 0,
    mirror: null as unknown as CloudMirror<T>,
    release: (data: T) => resolveLoad({ updatedAtMs: Date.now(), data: JSON.parse(JSON.stringify(data)) as T }),
    releaseEmpty: () => resolveLoad(null),
  };
  const raw: CloudMirror<T> = {
    load: () => {
      fake.loads += 1;
      return new Promise((resolve) => { resolveLoad = resolve; });
    },
    save: (data: T, updatedAtMs: number) => {
      fake.store = { updatedAtMs, data: JSON.parse(JSON.stringify(data)) as T };
      fake.saves += 1;
      return Promise.resolve();
    },
  };
  fake.mirror = saveGatedMirror(raw) as CloudMirror<T>;
  return fake;
}

type PairingSnap = Record<string, { createdAt: number; lastSeenAt: number; revokedAt?: number; isOwner?: boolean; ownerRelinquished?: boolean }>;

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data), 'utf-8');
}

function pairingSetup(name: string, fileData: PairingSnap | null) {
  const file = path.join(TMP_DIR, name);
  if (fileData) writeJson(file, fileData);
  pairing.setPairingRegistryFileForTests(file);
  const fake = deferredGatedMirror<PairingSnap>();
  pairing.setPairingRegistryMirrorForTests(fake.mirror);
  return fake;
}

// --- H1: adopting a not-yet-hydrated pairing must not delete it
await check('H1: adopt of a cloud-only pairing in the hydrate window deletes nothing', async () => {
  const fake = pairingSetup('h1.json', { [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true } });
  const hydrate = pairing.hydratePairingRegistryFromCloud();
  assert.strictEqual(pairing.adoptOwnerPairing(CLOUD_ONLY), false, 'unknown locally: adopt reports false');
  fake.release({
    [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true },
    [CLOUD_ONLY]: { createdAt: 2, lastSeenAt: 2 },
  });
  await hydrate;
  await pairing.flushPairingRegistryToCloud();
  assert.ok(pairing.listPairings().some((p) => p.id === CLOUD_ONLY), 'the cloud-only pairing must survive the failed adopt locally');
  assert.ok(!fake.store || fake.store.data[CLOUD_ONLY], 'no save may overwrite the cloud document without the cloud-only pairing');
});

// --- H2.1: a revoked browser signing in during the window stays revoked
await check('H2: registering a cloud-revoked pairing in the window does not un-revoke it', async () => {
  const fake = pairingSetup('h2-unrevoke.json', null);
  const hydrate = pairing.hydratePairingRegistryFromCloud();
  pairing.registerPairing(VICTIM); // admin sign-in, no local owner: claims isOwner locally
  fake.release({
    [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true },
    [VICTIM]: { createdAt: 2, lastSeenAt: 2, revokedAt: 3 },
  });
  await hydrate;
  await pairing.flushPairingRegistryToCloud();
  assert.ok(pairing.isPairingRevoked(VICTIM), 'revocation must win the merge');
  assert.ok(!pairing.isOwnerPairing(VICTIM), 'the in-window owner claim must not survive');
  assert.ok(typeof fake.store?.data[VICTIM]?.revokedAt === 'number', 'the cloud document must stay revoked');
  assert.ok(!fake.store?.data[VICTIM]?.isOwner, 'the cloud document must not gain isOwner for the revoked pairing');
});

// --- H2.2: non-admin sign-in on the owner browser relinquishes at merge
await check('H2: a non-admin sign-in over a cloud owner record relinquishes instead of stripping silently', async () => {
  const fake = pairingSetup('h2-ownerstrip.json', null);
  const hydrate = pairing.hydratePairingRegistryFromCloud();
  pairing.registerPairing(VICTIM, { claimOwnerIfNone: false });
  pairing.relinquishOwnerPairing(VICTIM); // unknown locally: intent must be recorded
  fake.release({
    [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true },
    [VICTIM]: { createdAt: 2, lastSeenAt: 2, isOwner: true },
  });
  await hydrate;
  await pairing.flushPairingRegistryToCloud();
  assert.ok(!pairing.isOwnerPairing(VICTIM), 'owner powers must be relinquished after the merge');
  assert.strictEqual(fake.store?.data[VICTIM]?.ownerRelinquished, true, 'the reclaim marker must be recorded in the cloud');
  assert.ok(pairing.isOwnerPairing(OWNER), 'the other owner is untouched');
});

// --- H2.4a: remove of a cloud-only id tombstones it
await check('H2: removing a cloud-only pairing in the window deletes it durably', async () => {
  const fake = pairingSetup('h2-remove.json', { [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true } });
  const hydrate = pairing.hydratePairingRegistryFromCloud();
  assert.ok(pairing.removePairing(CLOUD_ONLY), 'remove of a cloud-only id records the deletion');
  fake.release({
    [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true },
    [CLOUD_ONLY]: { createdAt: 2, lastSeenAt: 2, isOwner: true },
  });
  await hydrate;
  await pairing.flushPairingRegistryToCloud();
  assert.ok(!pairing.listPairings().some((p) => p.id === CLOUD_ONLY), 'removed pairing must not resurrect locally');
  assert.ok(!(CLOUD_ONLY in (fake.store?.data ?? {})), 'removed pairing must be deleted from the cloud');
});

// --- H2.4b: revoke of a cloud-only id records a revoked marker
await check('H2: revoking a cloud-only pairing in the window revokes it durably', async () => {
  const fake = pairingSetup('h2-revoke.json', { [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true } });
  const hydrate = pairing.hydratePairingRegistryFromCloud();
  assert.ok(pairing.revokePairing(CLOUD_ONLY), 'revoke of a cloud-only id records the revocation');
  fake.release({
    [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true },
    [CLOUD_ONLY]: { createdAt: 2, lastSeenAt: 2, isOwner: true },
  });
  await hydrate;
  await pairing.flushPairingRegistryToCloud();
  assert.ok(pairing.isPairingRevoked(CLOUD_ONLY), 'the pairing must read revoked after the merge');
  assert.ok(!pairing.isOwnerPairing(CLOUD_ONLY), 'revoke clears owner powers at the merge');
  assert.ok(typeof fake.store?.data[CLOUD_ONLY]?.revokedAt === 'number', 'the cloud document must carry the revocation');
});

// --- H2 root: writes BEFORE the hydrate starts also merge (cooldown window)
await check('H2: a revoke written before the hydrate starts is not clobbered by the cloud snapshot', async () => {
  const fake = pairingSetup('h2-before.json', {
    [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true },
    [OTHER]: { createdAt: 2, lastSeenAt: 2 },
  });
  assert.ok(pairing.revokePairing(OTHER), 'revoke before any hydrate attempt');
  const hydrate = pairing.hydratePairingRegistryFromCloud();
  fake.release({
    [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true },
    [OTHER]: { createdAt: 2, lastSeenAt: 2 },
    [CLOUD_ONLY]: { createdAt: 3, lastSeenAt: 3 },
  });
  await hydrate;
  await pairing.flushPairingRegistryToCloud();
  assert.ok(pairing.isPairingRevoked(OTHER), 'the pre-hydrate revoke must survive the merge');
  assert.ok(typeof fake.store?.data[OTHER]?.revokedAt === 'number', 'the pre-hydrate revoke must reach the cloud');
  assert.ok(fake.store?.data[CLOUD_ONLY], 'cloud-only records survive');
});

// --- H2.3: session claim over a cloud-owned session loses at merge
await check('H2: claiming a cloud-owned session in the window does not transfer ownership', async () => {
  const file = path.join(TMP_DIR, 'h2-claim.json');
  sessionOwners.setSessionOwnersFileForTests(file);
  const fake = deferredGatedMirror<Record<string, { owner: string; createdAt: number }>>();
  sessionOwners.setSessionOwnersMirrorForTests(fake.mirror);
  const hydrate = sessionOwners.hydrateSessionOwnersFromCloud();
  sessionOwners.claimSession('session_cloud', OTHER);
  fake.release({ session_cloud: { owner: VICTIM, createdAt: 2 } });
  await hydrate;
  await sessionOwners.flushSessionOwnersToCloud();
  assert.strictEqual(sessionOwners.getSessionOwner('session_cloud'), VICTIM, 'the recorded cloud owner must win the merge');
  assert.strictEqual(fake.store?.data.session_cloud?.owner, VICTIM, 'the cloud document must keep the recorded owner');
});

// --- H3 unit: the background wait reports unhydrated instead of proceeding
await check('H3: waitForPairingRegistryHydrated fails closed on a hung hydrate, then settles', async () => {
  const fake = pairingSetup('h3.json', null);
  const waiting = pairing.waitForPairingRegistryHydrated(150);
  assert.strictEqual(await waiting, false, 'a hung hydrate must report not-hydrated within the bound');
  fake.release({ [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true } });
  assert.strictEqual(await pairing.waitForPairingRegistryHydrated(5000), true, 'once the hydrate settles the wait reports hydrated');
  assert.ok(pairing.isOwnerPairing(OWNER));
});

// --- Load-failure semantics: a failed load is not an empty registry
await check('H2/H3 root: a failed cloud load neither settles empty nor opens the save gate', async () => {
  const file = path.join(TMP_DIR, 'loadfail.json');
  writeJson(file, { [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true } });
  pairing.setPairingRegistryFileForTests(file);
  let saves = 0;
  const raw: CloudMirror<PairingSnap> = {
    load: () => Promise.reject(new Error('cloud unreachable')),
    save: () => { saves += 1; return Promise.resolve(); },
  };
  pairing.setPairingRegistryMirrorForTests(saveGatedMirror(raw) as CloudMirror<PairingSnap>);
  const result = await pairing.hydratePairingRegistryFromCloud();
  assert.strictEqual(result.settled, false, 'a failed load must stay unsettled so it retries');
  pairing.registerPairing(OTHER);
  await pairing.flushPairingRegistryToCloud();
  assert.strictEqual(saves, 0, 'no whole-document save may push over a cloud record never read');
  assert.ok(pairing.isOwnerPairing(OWNER), 'the file fallback still serves locally');
});

await check('H3 root: a genuinely empty cloud settles (background work is not blocked forever)', async () => {
  const fake = pairingSetup('empty.json', null);
  const hydrate = pairing.hydratePairingRegistryFromCloud();
  fake.releaseEmpty();
  const result = await hydrate;
  assert.strictEqual(result.settled, true, 'no cloud doc + no file is a settled empty registry');
  assert.strictEqual(await pairing.waitForPairingRegistryHydrated(100), true);
});

// --- M3: cookie-claim hydrate is shared; boot hydrate marks hydrated
await check('M3: concurrent cookie-claim hydrates share one load and a release cannot resurrect', async () => {
  const file = path.join(TMP_DIR, 'm3-cookie.json');
  writeJson(file, { google: null, site: null });
  browser.setCookieStoreOwnersFileForTests(file);
  const fake = deferredGatedMirror<{ google: { owner: string; claimedAt: number } | null; site: null }>();
  browser.setCookieStoreOwnersMirrorForTests(fake.mirror);
  const boot = browser.hydrateCookieStoreClaimsFromCloud();
  browser.releaseCookieStoreOwner('google');
  const ensure = browser.ensureCookieStoreClaimsReady();
  assert.strictEqual(fake.loads, 1, 'ensure must join the in-flight boot hydrate, not start a second load');
  fake.release({ google: { owner: OWNER, claimedAt: 1 }, site: null });
  await boot;
  await ensure;
  await browser.flushCookieStoreClaimsToCloud();
  assert.strictEqual(browser.getCookieStoreOwner('google'), null, 'the released claim must not resurrect');
  assert.strictEqual(fake.store?.data.google, null, 'the release must reach the cloud');
  await browser.ensureCookieStoreClaimsReady();
  assert.strictEqual(fake.loads, 1, 'a settled boot hydrate marks the registry hydrated: no redundant reload');
});

// --- M3 + L1: live-owner hydrate shared; flush waits for it
await check('M3/L1: live-owner hydrate is shared and flush waits for the post-merge push', async () => {
  const file = path.join(TMP_DIR, 'm3-live.json');
  browser.setLiveSessionOwnersFileForTests(file);
  browser.resetLiveSessionOwnersForTests();
  browser.setLiveSessionOwnersFileForTests(file);
  const fake = deferredGatedMirror<Record<string, { owner: string; createdAtMs: number; workerUrl?: string }>>();
  browser.setLiveSessionOwnersMirrorForTests(fake.mirror);
  const boot = browser.hydrateLiveSessionOwnersFromCloud();
  browser.setLiveSessionOwnerForTests('sess_new', OWNER);
  let flushed = false;
  const flush = browser.flushLiveSessionOwnersToCloud().then(() => { flushed = true; });
  const ensure = browser.ensureLiveSessionOwnersReady();
  assert.strictEqual(fake.loads, 1, 'ensure must join the in-flight boot hydrate');
  await new Promise((r) => setTimeout(r, 60));
  assert.strictEqual(flushed, false, 'flush must wait for the in-flight hydrate (L1)');
  fake.release({ sess_cloud: { owner: OTHER, createdAtMs: Date.now() } });
  await boot;
  await ensure;
  await flush;
  assert.ok(flushed, 'flush resolves after the hydrate settles');
  assert.strictEqual(fake.store?.data.sess_new?.owner, OWNER, 'the in-window record must be durable after flush');
  assert.strictEqual(fake.store?.data.sess_cloud?.owner, OTHER, 'cloud-only records survive');
  await browser.ensureLiveSessionOwnersReady();
  assert.strictEqual(fake.loads, 1, 'a settled boot hydrate marks the map hydrated');
});

// --- M4: validators preserve ownerRelinquished / workerUrl
await check('M4: durable validators keep ownerRelinquished and workerUrl', () => {
  const pairings = durable.validatePairingRegistry({
    [VICTIM]: { createdAt: 1, lastSeenAt: 2, ownerRelinquished: true },
  });
  assert.strictEqual(pairings?.[VICTIM]?.ownerRelinquished, true, 'ownerRelinquished must survive cloud validation');
  const live = durable.validateLiveSessionOwners({
    sess_1: { owner: OWNER, createdAtMs: 5, workerUrl: 'https://worker.example' },
  });
  assert.strictEqual(live?.sess_1?.workerUrl, 'https://worker.example', 'workerUrl must survive cloud validation');
});

// --- L2: cap prune skips referenced pairings
await check('L2: the cap prune never evicts a pairing still referenced by sessions/jobs/claims', () => {
  const file = path.join(TMP_DIR, 'l2.json');
  pairing.setPairingRegistryFileForTests(file);
  pairing.setPairingRegistryMirrorForTests(null);
  pairing.setPairingRegistryMaxRecordsForTests(3);
  pairing.setPairingReferenceProvider(() => new Set([OTHER]));
  try {
    pairing.registerPairing(OWNER); // owner
    pairing.registerPairing(OTHER); // referenced, oldest prunable by age
    pairing.registerPairing(VICTIM);
    pairing.registerPairing(CLOUD_ONLY); // 4 > cap 3: VICTIM must go, not OTHER
    const ids = pairing.listPairings().map((p) => p.id);
    assert.ok(ids.includes(OTHER), 'a referenced pairing must not be evicted');
    assert.ok(!ids.includes(VICTIM), 'the oldest unreferenced pairing is evicted instead');
  } finally {
    pairing.setPairingRegistryMaxRecordsForTests(null);
    pairing.setPairingReferenceProvider(null);
  }
});

// --- Static wiring
const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');
const serverSrc = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
const jobsSrc = readFileSync(path.join(repoRoot, 'server/agent/jobs.ts'), 'utf8');
const orchestratorSrc = readFileSync(path.join(repoRoot, 'server/agent/apiOrchestrator.ts'), 'utf8');
const voiceSrc = readFileSync(path.join(repoRoot, 'server/agent/voiceLive.ts'), 'utf8');
const screencastSrc = readFileSync(path.join(repoRoot, 'server/agent/liveScreencastProxy.ts'), 'utf8');
const sliceFrom = (src: string, marker: string, length = 8000): string => {
  const at = src.indexOf(marker);
  assert.ok(at >= 0, `marker not found: ${marker}`);
  return src.slice(at, at + length);
};

await check('M1 static: POST /api/google/signin is exempt from the middleware revocation refusal', () => {
  const mw = sliceFrom(serverSrc, "app.use('/api', toAsyncHandler", 1600);
  assert.ok(mw.includes('/api/google/signin'), 'the sign-in route must be exempt so its fresh-pairing recovery can run');
  assert.ok(mw.includes("'POST'") || mw.includes('"POST"'), 'the exemption is POST-only');
});

await check('M2 static: unpair and revoke cancel turns/jobs before any flush', () => {
  const unpair = sliceFrom(serverSrc, "app.post('/api/auth/unpair'", 7000);
  assert.ok(unpair.indexOf('cancelTurnsForOwner(unpairedOwner)') < unpair.indexOf('flushPairingRegistryToCloud()'), 'unpair cancels turns before flushing');
  assert.ok(unpair.indexOf('cancelJobsForPairing(pairingId)') < unpair.indexOf('flushPairingRegistryToCloud()'), 'unpair cancels jobs before flushing');
  const revoke = sliceFrom(serverSrc, "app.post('/api/auth/pairings/:id/revoke'", 8000);
  assert.ok(revoke.indexOf('cancelTurnsForOwner(revokedOwner)') < revoke.indexOf('flushPairingRegistryToCloud()'), 'revoke cancels turns before flushing');
  assert.ok(revoke.indexOf('cancelJobsForPairing(id)') < revoke.indexOf('flushPairingRegistryToCloud()'), 'revoke cancels jobs before flushing');
});

await check('H3 static: job runner and boot resume fail closed on an unsettled hydrate', () => {
  const runJobTurn = sliceFrom(serverSrc, 'async function runJobTurn', 2000);
  assert.ok(runJobTurn.includes('waitForPairingRegistryHydrated'), 'runJobTurn must wait for the hydrate to settle, not the bounded ensure');
  assert.ok(jobsSrc.includes('JobDeferredError'), 'the pump must support deferring a job back to queued');
  const resume = sliceFrom(orchestratorSrc, 'export async function resumeInterruptedChatTurns', 2500);
  assert.ok(resume.includes('waitForPairingRegistryHydrated'), 'boot resume must wait for the hydrate to settle');
});

await check('M5 static: WS upgrades hydrate the pairing registry before the revocation read', () => {
  const voice = sliceFrom(voiceSrc, "if (pathname !== VOICE_LIVE_PATH)", 2500);
  assert.ok(voice.indexOf('ensurePairingRegistryReady()') >= 0, 'voice upgrade must ensure the pairing registry');
  assert.ok(voice.indexOf('ensurePairingRegistryReady()') < voice.indexOf('isPairingRevoked(resolvePairingId(req))'), 'voice ensure precedes the revocation read');
  const screen = sliceFrom(screencastSrc, 'if (pathname !== LIVE_SCREENCAST_WS_PATH)', 2500);
  assert.ok(screen.indexOf('ensurePairingRegistryReady()') >= 0, 'screencast upgrade must ensure the pairing registry');
  assert.ok(screen.indexOf('ensurePairingRegistryReady()') < screen.indexOf('isPairingRevoked(resolvePairingId(req))'), 'screencast ensure precedes the revocation read');
});

if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
