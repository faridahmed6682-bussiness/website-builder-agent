// R2-P2-S07 — pairing / sessions Pass 2 fixes: boot hydrate before
// job worker + resume (H1, incl. merged S22-M5), write-during-hydrate
// durability + deletion tombstones (H2), hydrate-timeout cooldown +
// concurrent middleware ensures (M1), Google sign-in fresh id for a
// revoked pairing (M2), unpair work/claim cleanup (M3), revoke cookie
// claim hydrate+flush (L1), /api/auth/me + /projects hydrate/revocation
// (L2), pairing registry save-skip + soft cap (L3).
//
// Run: npx tsx server/agent/__tests__/test-r2p2-s07-pairing-sessions.ts
// Exit 0 on pass, non-zero on failure.
//
// H2 regression shape: the cloud mirror is the REAL saveGatedMirror
// over a deferred-load fake, so a revoke/remove/release/claim made
// while the hydrate load is in flight has its own save dropped by the
// gate exactly as in production. On un-fixed code the cloud document
// still holds the pre-write snapshot after the merge (revoke
// resurrects at redeploy, deletion resurrects at once); after the fix
// the post-merge re-push carries the write and tombstones stop the
// merge adopting deleted records back.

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

const TMP_DIR = await fsp.mkdtemp(path.join(os.tmpdir(), 'wba-r2p2-s07-'));
process.chdir(TMP_DIR);

const pairing = await import('../pairingRegistry.ts');
const sessionOwners = await import('../sessionOwnership.ts');
const browser = await import('../browserWorker.ts');
const { saveGatedMirror } = await import('../durableRegistries.ts');
const { setPairingIdCookie } = await import('../../auth.ts');

/** Deferred-load fake cloud behind the real save gate: load() hangs
 * until release(), save() records into `store` (and counts). */
function deferredGatedMirror<T>() {
  let resolveLoad!: (snap: { updatedAtMs: number; data: T } | null) => void;
  const fake = {
    store: null as { updatedAtMs: number; data: T } | null,
    saves: 0,
    mirror: null as unknown as CloudMirror<T>,
    release: (data: T) => resolveLoad({ updatedAtMs: Date.now(), data: JSON.parse(JSON.stringify(data)) as T }),
  };
  const raw: CloudMirror<T> = {
    load: () => new Promise((resolve) => { resolveLoad = resolve; }),
    save: (data: T, updatedAtMs: number) => {
      fake.store = { updatedAtMs, data: JSON.parse(JSON.stringify(data)) as T };
      fake.saves += 1;
      return Promise.resolve();
    },
  };
  fake.mirror = saveGatedMirror(raw) as CloudMirror<T>;
  return fake;
}

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data), 'utf-8');
}

// --- M2 unit: forceNew actually mints (clear-then-set re-issued the
// revoked id because setPairingIdCookie re-reads the request cookie)
await check('M2: setPairingIdCookie forceNew mints a fresh id, default keeps the presented one', () => {
  const req = { headers: { cookie: `nexus_pair_id=${OTHER}` } };
  let cookieValue = '';
  const res = { cookie: (_name: string, value: string) => { cookieValue = value; } };
  assert.strictEqual(setPairingIdCookie(req as never, res as never), OTHER, 'default keeps the presented id');
  const fresh = setPairingIdCookie(req as never, res as never, { forceNew: true });
  assert.notStrictEqual(fresh, OTHER, 'forceNew must not re-issue the presented (revoked) id');
  assert.ok(/^[0-9a-f]{32}$/.test(fresh), 'fresh id is a 32-hex pairing id');
  assert.strictEqual(cookieValue, fresh, 'the cookie carries the fresh id');
});

// --- H2: revoke during hydrate is durable in the cloud after merge
await check('H2: a revoke made during the boot hydrate reaches the cloud (no resurrection at redeploy)', async () => {
  const file = path.join(TMP_DIR, 'pairings-h2-revoke.json');
  writeJson(file, {
    [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true },
    [OTHER]: { createdAt: 2, lastSeenAt: 2 },
  });
  pairing.setPairingRegistryFileForTests(file);
  const fake = deferredGatedMirror<Record<string, { createdAt: number; lastSeenAt: number; revokedAt?: number; isOwner?: boolean }>>();
  pairing.setPairingRegistryMirrorForTests(fake.mirror);
  const hydrate = pairing.hydratePairingRegistryFromCloud();
  assert.ok(pairing.revokePairing(OTHER), 'revoke during hydrate succeeds locally');
  const flush = pairing.flushPairingRegistryToCloud();
  fake.release({
    [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true },
    [OTHER]: { createdAt: 2, lastSeenAt: 2 },
    [CLOUD_ONLY]: { createdAt: 3, lastSeenAt: 3 },
  });
  await hydrate;
  await flush;
  assert.ok(pairing.isPairingRevoked(OTHER), 'revoked locally after merge');
  assert.ok(typeof fake.store?.data[OTHER]?.revokedAt === 'number', 'the cloud document must carry the revocation after the merge');
  assert.ok(fake.store?.data[CLOUD_ONLY], 'cloud-only records survive the post-merge push');
  assert.ok(pairing.listPairings().some((p) => p.id === CLOUD_ONLY), 'cloud-only record adopted locally');
});

// --- H2: unpair (remove) during hydrate does not resurrect
await check('H2: a pairing removed during the hydrate is not adopted back from the cloud', async () => {
  const file = path.join(TMP_DIR, 'pairings-h2-remove.json');
  writeJson(file, {
    [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true },
    [VICTIM]: { createdAt: 2, lastSeenAt: 2 },
  });
  pairing.setPairingRegistryFileForTests(file);
  const fake = deferredGatedMirror<Record<string, { createdAt: number; lastSeenAt: number; isOwner?: boolean }>>();
  pairing.setPairingRegistryMirrorForTests(fake.mirror);
  const hydrate = pairing.hydratePairingRegistryFromCloud();
  assert.ok(pairing.removePairing(VICTIM), 'remove during hydrate succeeds locally');
  fake.release({
    [OWNER]: { createdAt: 1, lastSeenAt: 1, isOwner: true },
    [VICTIM]: { createdAt: 2, lastSeenAt: 2 },
    [CLOUD_ONLY]: { createdAt: 3, lastSeenAt: 3 },
  });
  await hydrate;
  await pairing.flushPairingRegistryToCloud();
  assert.ok(!pairing.listPairings().some((p) => p.id === VICTIM), 'removed pairing must not resurrect in the local registry');
  assert.ok(!(VICTIM in (fake.store?.data ?? {})), 'removed pairing must be deleted from the cloud document too');
  assert.ok(fake.store?.data[CLOUD_ONLY], 'cloud-only records survive');
});

// --- H2: session-owner claim during hydrate reaches the cloud
await check('H2: a session claim made during the hydrate reaches the cloud', async () => {
  const file = path.join(TMP_DIR, 'owners-h2-claim.json');
  writeJson(file, { session_one: { owner: OWNER, createdAt: 1 } });
  sessionOwners.setSessionOwnersFileForTests(file);
  const fake = deferredGatedMirror<Record<string, { owner: string; createdAt: number }>>();
  sessionOwners.setSessionOwnersMirrorForTests(fake.mirror);
  const hydrate = sessionOwners.hydrateSessionOwnersFromCloud();
  sessionOwners.claimSession('session_new', OTHER);
  fake.release({
    session_one: { owner: OWNER, createdAt: 1 },
    session_cloud: { owner: VICTIM, createdAt: 2 },
  });
  await hydrate;
  await sessionOwners.flushSessionOwnersToCloud();
  assert.strictEqual(fake.store?.data.session_new?.owner, OTHER, 'the in-window claim must be durable in the cloud');
  assert.strictEqual(fake.store?.data.session_cloud?.owner, VICTIM, 'cloud-only records survive the post-merge push');
  assert.strictEqual(sessionOwners.getSessionOwner('session_cloud'), VICTIM, 'cloud-only record adopted locally');
});

// --- H2: session-owner prune during hydrate does not resurrect
await check('H2: a session-owner record pruned during the hydrate is not adopted back', async () => {
  const file = path.join(TMP_DIR, 'owners-h2-prune.json');
  writeJson(file, {
    session_old: { owner: OWNER, createdAt: 1 },
    session_keep: { owner: OWNER, createdAt: 100 },
  });
  sessionOwners.setSessionOwnersFileForTests(file);
  const fake = deferredGatedMirror<Record<string, { owner: string; createdAt: number }>>();
  sessionOwners.setSessionOwnersMirrorForTests(fake.mirror);
  const hydrate = sessionOwners.hydrateSessionOwnersFromCloud();
  assert.strictEqual(sessionOwners.pruneSessionOwners(1), 1, 'the oldest no-data record is pruned in the window');
  fake.release({
    session_old: { owner: OWNER, createdAt: 1 },
    session_keep: { owner: OWNER, createdAt: 100 },
    session_cloud: { owner: VICTIM, createdAt: 2 },
  });
  await hydrate;
  await sessionOwners.flushSessionOwnersToCloud();
  assert.strictEqual(sessionOwners.getSessionOwner('session_old'), null, 'pruned record must not resurrect locally');
  assert.ok(!('session_old' in (fake.store?.data ?? {})), 'pruned record must be gone from the cloud document');
  assert.ok(fake.store?.data.session_cloud, 'cloud-only records survive');
});

// --- H2: cookie-claim release during hydrate (known + cloud-only)
await check('H2: a cookie-store claim released during the hydrate stays released', async () => {
  const file = path.join(TMP_DIR, 'cookie-claims-h2.json');
  writeJson(file, { google: { owner: OWNER, claimedAt: 1 }, site: null });
  browser.setCookieStoreOwnersFileForTests(file);
  const fake = deferredGatedMirror<{ google: { owner: string; claimedAt: number } | null; site: { owner: string; claimedAt: number } | null }>();
  browser.setCookieStoreOwnersMirrorForTests(fake.mirror);
  const hydrate = browser.hydrateCookieStoreClaimsFromCloud();
  browser.releaseCookieStoreOwner('google');
  fake.release({ google: { owner: OWNER, claimedAt: 1 }, site: { owner: OTHER, claimedAt: 2 } });
  await hydrate;
  await browser.flushCookieStoreClaimsToCloud();
  assert.strictEqual(browser.getCookieStoreOwner('google'), null, 'released claim must not resurrect locally');
  assert.strictEqual(fake.store?.data.google, null, 'released claim must be released in the cloud document');
  assert.strictEqual(browser.getCookieStoreOwner('site'), OTHER, 'cloud-only claim adopted');
  assert.strictEqual(fake.store?.data.site?.owner, OTHER, 'cloud-only claim survives the post-merge push');
});

await check('H2: releasing a cloud-only cookie claim during the hydrate still releases it', async () => {
  const file = path.join(TMP_DIR, 'cookie-claims-h2-cloudonly.json');
  writeJson(file, { google: null, site: null });
  browser.setCookieStoreOwnersFileForTests(file);
  const fake = deferredGatedMirror<{ google: { owner: string; claimedAt: number } | null; site: null }>();
  browser.setCookieStoreOwnersMirrorForTests(fake.mirror);
  const hydrate = browser.hydrateCookieStoreClaimsFromCloud();
  browser.releaseCookieStoreOwner('google');
  fake.release({ google: { owner: OWNER, claimedAt: 1 }, site: null });
  await hydrate;
  await browser.flushCookieStoreClaimsToCloud();
  assert.strictEqual(browser.getCookieStoreOwner('google'), null, 'cloud-only claim must not be adopted over the release');
  assert.strictEqual(fake.store?.data.google, null, 'the release must reach the cloud document');
});

// --- L3: lastSeen-only re-registration skips the save; soft cap prunes
await check('L3: a lastSeen-only re-registration within the window writes nothing', async () => {
  const file = path.join(TMP_DIR, 'pairings-l3.json');
  pairing.setPairingRegistryFileForTests(file);
  let saves = 0;
  pairing.setPairingRegistryMirrorForTests({
    load: () => Promise.resolve(null),
    save: () => { saves += 1; return Promise.resolve(); },
  });
  pairing.registerPairing(OWNER);
  pairing.registerPairing(OTHER);
  await pairing.flushPairingRegistryToCloud();
  assert.strictEqual(saves, 2, 'two real registrations save twice');
  const fileBefore = fs.readFileSync(file, 'utf-8');
  pairing.registerPairing(OTHER);
  pairing.registerPairing(OWNER);
  await pairing.flushPairingRegistryToCloud();
  assert.strictEqual(saves, 2, 'lastSeen-only re-registrations must not save to the cloud');
  assert.strictEqual(fs.readFileSync(file, 'utf-8'), fileBefore, 'lastSeen-only re-registrations must not rewrite the file');
});

await check('L3: the soft cap prunes oldest non-owner records, never owner or revoked', () => {
  const file = path.join(TMP_DIR, 'pairings-l3-cap.json');
  pairing.setPairingRegistryFileForTests(file);
  pairing.setPairingRegistryMirrorForTests(null);
  pairing.setPairingRegistryMaxRecordsForTests(3);
  try {
    pairing.registerPairing(OWNER); // owner
    pairing.registerPairing(VICTIM);
    assert.ok(pairing.revokePairing(VICTIM));
    pairing.registerPairing(OTHER);
    pairing.registerPairing(CLOUD_ONLY); // 4 records > cap 3: OTHER is the only prunable one
    const ids = pairing.listPairings().map((p) => p.id);
    assert.ok(ids.includes(OWNER), 'owner record is never pruned');
    assert.ok(ids.includes(CLOUD_ONLY), 'the just-registered record is exempt from its own prune');
    assert.ok(!ids.includes(OTHER), 'the oldest prunable record is evicted at the cap');
    assert.ok(pairing.isPairingRevoked(VICTIM), 'revoked records are never pruned');
  } finally {
    pairing.setPairingRegistryMaxRecordsForTests(null);
  }
});

// --- Static wiring (server.ts is not unit-importable standalone)
const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');
const serverSrc = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
const sliceFrom = (marker: string, length = 6000): string => {
  const at = serverSrc.indexOf(marker);
  assert.ok(at >= 0, `marker not found: ${marker}`);
  return serverSrc.slice(at, at + length);
};

await check('H1 static: durable registries hydrate before the job worker and resume start', () => {
  const boot = sliceFrom('await initDurableRegistries();', 3000);
  assert.ok(boot.indexOf('startJobWorker(runJobTurn)') > 0, 'job worker starts after the hydrate');
  assert.ok(boot.indexOf('resumeInterruptedChatTurns()') > 0, 'resume starts after the hydrate');
  assert.ok(boot.includes('resumeInterruptedChatTurns()'), 'resume runs after the hydrate (it waits for settle internally, R2-P3-S07-H3)');
  const runJobTurn = sliceFrom('async function runJobTurn', 2000);
  assert.ok(
    runJobTurn.indexOf('waitForPairingRegistryHydrated()') >= 0
      && runJobTurn.indexOf('waitForPairingRegistryHydrated()') < runJobTurn.indexOf('isPairingRevoked(job.pairingId)'),
    'runJobTurn waits for the hydrate to settle before its revocation check',
  );
});

await check('M1 static: the /api middleware awaits both registry ensures concurrently', () => {
  assert.ok(
    serverSrc.includes('await Promise.all([ensurePairingRegistryReady(), ensureSessionOwnersReady()]);'),
    'middleware ensures must run concurrently, not sequentially',
  );
});

await check('M2 static: Google sign-in hydrates and mints fresh for a revoked id before storing identity', () => {
  const signin = sliceFrom("app.post('/api/google/signin'", 17000); // Pass3 lengthened the route; store is ~9.5k in
  assert.ok(signin.indexOf('ensurePairingRegistryReady()') >= 0 && signin.indexOf('ensurePairingRegistryReady()') < signin.indexOf('storeFirebaseIdentity(pairingId, profile)'), 'hydrate before identity store');
  assert.ok(signin.includes('isPairingRevoked(presentedPairingId)'), 'presented id revocation is checked');
  assert.ok(signin.includes('presentedRevoked || accountSwitch') && signin.includes('forceNew: mintingNew'), 'a revoked presented id mints a fresh pairing');
});

await check('M3/L1 static: unpair mirrors revoke cleanup; revoke hydrates and flushes cookie claims', () => {
  const unpair = sliceFrom("app.post('/api/auth/unpair'", 6000);
  for (const needle of [
    'ensureCookieStoreClaimsReady()',
    'closeVoiceLiveSessionsForOwner(unpairedOwner)',
    'closeLiveScreencastsForOwner(unpairedOwner)',
    'releaseCookieStoreOwner(store)',
    'flushCookieStoreClaimsToCloud()',
    'cancelTurnsForOwner(unpairedOwner)',
    'cancelJobsForPairing(pairingId)',
    'cancelJobTurn(jobId)',
  ]) {
    assert.ok(unpair.includes(needle), `unpair must include ${needle}`);
  }
  const revoke = sliceFrom("app.post('/api/auth/pairings/:id/revoke'", 7000);
  assert.ok(revoke.includes('ensureCookieStoreClaimsReady()'), 'revoke hydrates cookie claims before releasing');
  assert.ok(revoke.includes('flushCookieStoreClaimsToCloud()'), 'revoke flushes the claim release');
});

await check('L2 static: /api/auth/me hydrates; /projects hydrates and refuses revoked pairings', () => {
  const me = sliceFrom("app.get('/api/auth/me'", 800);
  assert.ok(me.includes('ensurePairingRegistryReady()'), 'me must hydrate before reading isOwner');
  const projects = sliceFrom("app.use('/projects', toAsyncHandler", 2500);
  assert.ok(projects.includes('ensurePairingRegistryReady()'), 'projects gate hydrates the pairing registry');
  assert.ok(projects.includes('isPairingRevoked(resolvePairingId(req))'), 'projects gate refuses a revoked pairing');
});

// --- M1: timeout cooldown (one ~10 s round for all three registries)
await check('M1: after a hydrate timeout, later ensures serve file-only instead of re-awaiting', async () => {
  const hung: CloudMirror<never> = {
    load: () => new Promise(() => {}),
    save: () => Promise.resolve(),
  };
  pairing.setPairingRegistryMirrorForTests(hung as never);
  sessionOwners.setSessionOwnersMirrorForTests(hung as never);
  browser.setCookieStoreOwnersMirrorForTests(hung as never);
  // Keep the event loop alive: the ensures' timeout timers are unref'd
  // (correct in the server), so without a ref'd handle Node would exit
  // with an unsettled top-level await before the bound fires.
  const keepAlive = setInterval(() => {}, 1000);
  const started = Date.now();
  await Promise.all([
    pairing.ensurePairingRegistryReady(),
    sessionOwners.ensureSessionOwnersReady(),
    browser.ensureCookieStoreClaimsReady(),
  ]);
  const firstMs = Date.now() - started;
  assert.ok(firstMs >= 9000 && firstMs < 20000, `first ensure round is bounded ~10 s (took ${String(firstMs)}ms)`);
  const secondStarted = Date.now();
  await Promise.all([
    pairing.ensurePairingRegistryReady(),
    sessionOwners.ensureSessionOwnersReady(),
    browser.ensureCookieStoreClaimsReady(),
  ]);
  const secondMs = Date.now() - secondStarted;
  assert.ok(secondMs < 1000, `cooldown round must return at once (took ${String(secondMs)}ms)`);
  clearInterval(keepAlive);
  pairing.setPairingRegistryMirrorForTests(null);
  sessionOwners.setSessionOwnersMirrorForTests(null);
  browser.setCookieStoreOwnersMirrorForTests(null);
});

if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
