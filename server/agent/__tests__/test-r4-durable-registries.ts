// Round-4 final audit — durable-registries cluster (S03 H1/H2, M3,
// M4, M5, L6, L7).
//
// Run: npx tsx server/agent/__tests__/test-r4-durable-registries.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services: all state lives in a temp cwd's data/ dir (chdir
// BEFORE importing — the agent modules resolve data paths at load),
// Firestore is an in-memory fake mirror injected through the
// ForTests setters, and the worker is a fetch stub. A "redeploy" is
// simulated by deleting data/ entirely + dropping the in-memory
// caches — exactly what Render does to the site (the worker's own
// store is untouched, like the real worker service).
//
// Cases:
//   H1/H2  A cookie-store claim survives a simulated redeploy
//     (data/ wiped, Firestore record intact): the owner keeps access,
//     tryClaim succeeds for the owner (no 403 on their own import),
//     a non-owner still cannot claim. The merge rule is proven both
//     ways: a stale file never overrides a Firestore record, and a
//     strictly newer file is adopted UP to the cloud.
//   M3  A status GET never seals: the two GET handlers contain no
//     seal call (static), while all four POST/DELETE handlers do.
//   M4  The dead legacy-reclaim path is gone: a cookie-less caller
//     cannot reclaim an unknown-sealed store; an OWNER pairing can.
//     Owner delete-then-import works, and the UI warns to keep the
//     cookies.txt export before any delete (static) + the 403s say
//     what happened (static).
//   No-cloud  With no Firestore mirror the file behaviour is exactly
//     as before (claim survives a cache drop via the file; seal works).
//   M5  Live-session owners survive a restart: re-adoption re-binds
//     the surviving tab and drops the session-gone one; a worker
//     outage keeps every record ('unknown' never orphans a tab).
//   H2  Session-owners + pairings survive a redeploy the same way.
//   L6  Cap probes run concurrently with a 5 s probe timeout
//     (timing + static).
//   L7  /close and per-session cookie-inject answer the typed pause
//     (static).

import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PAIRING_OWNER = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);
const TOKEN = 'r4-durable-reg-test-token-0123456789abcdef';
const WORKER_KEY = 'fake-worker-key-for-tests-only';

process.env.SERVER_AUTH_TOKEN = TOKEN;
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = WORKER_KEY;
process.env.GEMINI_API_KEY = '';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const TMP_DIR = await fsp.mkdtemp(path.join(os.tmpdir(), 'wba-r4-durable-reg-'));
process.chdir(TMP_DIR);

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

/** In-memory fake Firestore mirror (CloudMirror<T>): load/save never
 * touch the network. The test reads/writes `fake.store` directly to
 * stage cloud records with chosen updatedAtMs values. */
function makeFakeMirror<T>() {
  const fake = {
    store: null as { updatedAtMs: number; data: T } | null,
    saves: 0,
    mirror: null as unknown as import('../cloudMirror.ts').CloudMirror<T>,
  };
  fake.mirror = {
    // R2-P3-S06-M1: a null store is a provably-empty cloud document.
    lastLoadOutcome: () => (fake.store ? 'record' : 'empty'),
    load: () => Promise.resolve(fake.store
      ? { updatedAtMs: fake.store.updatedAtMs, data: JSON.parse(JSON.stringify(fake.store.data)) as T }
      : null),
    save: (data: T, updatedAtMs: number) => {
      fake.store = { updatedAtMs, data: JSON.parse(JSON.stringify(data)) as T };
      fake.saves += 1;
      return Promise.resolve();
    },
  };
  return fake;
}

/** A fake mirror whose load() hangs until release() is called — for
 * proving a write that lands mid-hydrate is merged, not clobbered. */
function makeDeferredMirror<T>() {
  let resolveLoad!: (snap: { updatedAtMs: number; data: T } | null) => void;
  const fake = {
    store: null as { updatedAtMs: number; data: T } | null,
    saves: 0,
    mirror: null as unknown as import('../cloudMirror.ts').CloudMirror<T>,
    release: (snap: { updatedAtMs: number; data: T } | null) => resolveLoad(snap),
  };
  fake.mirror = {
    load: () =>
      new Promise<{ updatedAtMs: number; data: T } | null>((resolve) => {
        resolveLoad = resolve;
      }),
    save: (data: T, updatedAtMs: number) => {
      fake.store = { updatedAtMs, data: JSON.parse(JSON.stringify(data)) as T };
      fake.saves += 1;
      return Promise.resolve();
    },
  };
  return fake;
}

async function wipeDataDir(): Promise<void> {
  await fsp.rm(path.join(TMP_DIR, 'data'), { recursive: true, force: true });
}

const {
  canAccessCookieStore,
  claimCookieStoreOwner,
  tryClaimCookieStoreOwner,
  releaseCookieStoreOwner,
  getCookieStoreOwner,
  getCookieStoreOwnerForTests,
  resetCookieStoreOwnersForTests,
  dropCookieStoreOwnersCacheForTests,
  setCookieStoreOwnersMirrorForTests,
  ensureCookieStoreClaimsReady,
  hydrateCookieStoreClaimsFromCloud,
  flushCookieStoreClaimsToCloud,
  sealCookieStoreIfOccupied,
  UNKNOWN_COOKIE_STORE_OWNER,
  setLiveSessionOwnerForTests,
  setLiveSessionOwnersMirrorForTests,
  resetLiveSessionOwnersForTests,
  dropLiveSessionOwnersCacheForTests,
  ensureLiveSessionOwnersReady,
  hydrateLiveSessionOwnersFromCloud,
  flushLiveSessionOwnersToCloud,
  readoptLiveSessions,
  getLiveSessionOwner,
  canAccessLiveSession,
  startLiveSession,
} = await import('../browserWorker.ts');
const {
  registerPairing,
  isOwnerPairing,
  hydratePairingRegistryFromCloud,
  ensurePairingRegistryReady,
  flushPairingRegistryToCloud,
  setPairingRegistryMirrorForTests,
  resetPairingRegistryForTests,
} = await import('../pairingRegistry.ts');
const {
  claimSession,
  getSessionOwner,
  ensureSessionAccess,
  hydrateSessionOwnersFromCloud,
  flushSessionOwnersToCloud,
  setSessionOwnersMirrorForTests,
  resetSessionOwnershipForTests,
} = await import('../sessionOwnership.ts');
const {
  initDurableRegistries,
  validateCookieStoreClaims,
  validateSessionOwners,
  validatePairingRegistry,
  validateLiveSessionOwners,
} = await import('../durableRegistries.ts');

// ---------------------------------------------------------------------------
// 0. Boot wiring with no cloud: never throws, 0 hydrated, file-only.
// ---------------------------------------------------------------------------
await check('H2: initDurableRegistries with no Firestore configured never throws and hydrates 0/4', async () => {
  const result = await initDurableRegistries();
  assert.strictEqual(result.hydratedFromCloud, 0, 'no cloud records exist yet');
});

// Install the fake mirrors (one per registry).
const claimsMirror = makeFakeMirror<import('../browserWorker.ts').CookieStoreClaims>();
const liveMirror = makeFakeMirror<import('../browserWorker.ts').LiveSessionOwnersSnapshot>();
const ownersMirror = makeFakeMirror<import('../sessionOwnership.ts').SessionOwnersSnapshot>();
const pairingsMirror = makeFakeMirror<import('../pairingRegistry.ts').PairingRegistrySnapshot>();
setCookieStoreOwnersMirrorForTests(claimsMirror.mirror);
setLiveSessionOwnersMirrorForTests(liveMirror.mirror);
setSessionOwnersMirrorForTests(ownersMirror.mirror);
setPairingRegistryMirrorForTests(pairingsMirror.mirror);

// The owner pairing: first registration claims ownership.
// R2-P3-S06-M1: registration claims only against a KNOWN registry —
// hydrate first, exactly as the pair/sign-in routes do.
await ensurePairingRegistryReady();
registerPairing(PAIRING_OWNER);
assert.strictEqual(isOwnerPairing(PAIRING_OWNER), true);
registerPairing(PAIRING_B);
assert.strictEqual(isOwnerPairing(PAIRING_B), false);

// ---------------------------------------------------------------------------
// H1/H2 — the cookie claim survives a simulated redeploy.
// ---------------------------------------------------------------------------
await check('H1/H2: the owner claim survives a redeploy (data/ wiped, Firestore intact) — owner import succeeds, no unknown seal', async () => {
  resetCookieStoreOwnersForTests();
  claimsMirror.store = null;
  await ensureCookieStoreClaimsReady();
  claimCookieStoreOwner('google', PAIRING_OWNER);
  await flushCookieStoreClaimsToCloud();
  // Explicit cast: TS otherwise keeps the initializer's flow type
  // (`null`, from the `store = null` reset above) for this const.
  const storedClaim = claimsMirror.store as { updatedAtMs: number; data: import('../browserWorker.ts').CookieStoreClaims } | null;
  assert.ok(storedClaim, 'the claim must have been written to the durable home');
  assert.strictEqual(storedClaim.data.google?.owner, PAIRING_OWNER);

  // Simulated Render redeploy: data/ is wiped, the process restarts
  // (in-memory caches dropped), the worker still holds the cookies.
  await wipeDataDir();
  dropCookieStoreOwnersCacheForTests();
  await ensureCookieStoreClaimsReady();
  assert.strictEqual(getCookieStoreOwner('google'), PAIRING_OWNER, 'the claim must reload from Firestore after a redeploy');
  assert.strictEqual(canAccessCookieStore('google', PAIRING_OWNER), true, 'the owner keeps access after a redeploy');
  // The acceptance: the owner's own import succeeds — no 403, and the
  // store is NOT sealed unknown by the first touch after the deploy.
  assert.strictEqual(tryClaimCookieStoreOwner('google', PAIRING_OWNER), true, 'the owner must be able to (re-)import after a redeploy');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), PAIRING_OWNER, 'the store must not be sealed unknown');
  // Negative controls: a non-owner still cannot claim or import.
  assert.strictEqual(tryClaimCookieStoreOwner('google', PAIRING_B), false, 'a non-owner must NOT claim after a redeploy');
  assert.strictEqual(canAccessCookieStore('google', PAIRING_B, { forImport: true }), false);
  assert.strictEqual(getCookieStoreOwnerForTests('google'), PAIRING_OWNER, 'the failed claim must not overwrite the owner');
});

// ---------------------------------------------------------------------------
// H2 — merge rule: a stale file never overrides Firestore; a strictly
// newer file is adopted UP.
// ---------------------------------------------------------------------------
const CLAIMS_FILE = path.join(TMP_DIR, 'data', 'cookie-store-owners.json');

await check('H2: a stale file never silently overrides a Firestore record', async () => {
  resetCookieStoreOwnersForTests();
  const now = Date.now();
  claimsMirror.store = {
    updatedAtMs: now,
    data: { google: { owner: PAIRING_OWNER, claimedAt: now - 1000 }, site: null },
  };
  // A file claiming someone else, with an OLDER mtime than the cloud.
  await fsp.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
  fs.writeFileSync(CLAIMS_FILE, JSON.stringify({ google: { owner: PAIRING_B, claimedAt: now - 2000 }, site: null }, null, 2), 'utf-8');
  await fsp.utimes(CLAIMS_FILE, new Date(now - 60_000), new Date(now - 60_000));
  dropCookieStoreOwnersCacheForTests();
  await ensureCookieStoreClaimsReady();
  assert.strictEqual(getCookieStoreOwner('google'), PAIRING_OWNER, 'the Firestore record must win over a stale file');
  assert.strictEqual(canAccessCookieStore('google', PAIRING_B), false, 'the stale file owner must NOT gain access');
  // And the file was rewritten to match the cloud record.
  const onDisk = JSON.parse(fs.readFileSync(CLAIMS_FILE, 'utf-8')) as Record<string, { owner?: unknown } | undefined>;
  assert.strictEqual(onDisk.google?.owner, PAIRING_OWNER, 'the stale file must be replaced by the cloud record');
});

await check('H2: a strictly newer file is adopted UP to the cloud (failed cloud save recovery)', async () => {
  resetCookieStoreOwnersForTests();
  const now = Date.now();
  claimsMirror.store = {
    updatedAtMs: now - 60_000,
    data: { google: { owner: PAIRING_OWNER, claimedAt: now - 70_000 }, site: null },
  };
  // A file claiming someone else, with a NEWER mtime (it holds a write
  // the cloud has not seen yet — e.g. a failed cloud save).
  await fsp.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
  fs.writeFileSync(CLAIMS_FILE, JSON.stringify({ google: { owner: PAIRING_B, claimedAt: now - 1000 }, site: null }, null, 2), 'utf-8');
  await fsp.utimes(CLAIMS_FILE, new Date(now), new Date(now));
  const savesBefore = claimsMirror.saves;
  dropCookieStoreOwnersCacheForTests();
  await ensureCookieStoreClaimsReady();
  assert.strictEqual(getCookieStoreOwner('google'), PAIRING_B, 'the newer file must win (it holds an unseen write)');
  assert.ok(claimsMirror.saves > savesBefore, 'the newer file must be pushed UP to the cloud at once');
  const adopted = claimsMirror.store;
  assert.ok(adopted, 'the cloud must hold a record after adoption');
  assert.strictEqual(adopted.data.google?.owner, PAIRING_B, 'the cloud must now hold the adopted record');
});

// ---------------------------------------------------------------------------
// M3 — a status GET never seals (static + behavioural).
// ---------------------------------------------------------------------------
const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');
const serverSrc = fs.readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
const workerSrc = fs.readFileSync(path.join(repoRoot, 'server', 'agent', 'browserWorker.ts'), 'utf8');
const panelSrc = fs.readFileSync(path.join(repoRoot, 'src', 'components', 'GoogleCookieImport.tsx'), 'utf8');

function handlerSlice(start: string, end: string): string {
  const s = serverSrc.indexOf(start);
  const e = serverSrc.indexOf(end, s + start.length);
  assert.ok(s >= 0 && e > s, `cannot slice ${start}`);
  return serverSrc.slice(s, e);
}

await check('M3: the two GET handlers never seal; all four POST/DELETE handlers do (static)', () => {
  const getGoogle = handlerSlice("app.get('/api/browser/live/google-cookies'", "app.post('/api/browser/live/google-cookies'");
  const getSite = handlerSlice("app.get('/api/browser/live/site-cookies'", "app.post('/api/browser/live/site-cookies'");
  assert.ok(!getGoogle.includes('sealCookieStoreIfOccupied'), 'the Google status GET must NOT seal');
  assert.ok(!getSite.includes('sealCookieStoreIfOccupied'), 'the site status GET must NOT seal');
  assert.ok(getGoogle.includes('ensureCookieStoreClaimsReady'), 'the Google status GET must still load the durable record');
  assert.ok(getSite.includes('ensureCookieStoreClaimsReady'), 'the site status GET must still load the durable record');
  const postGoogle = handlerSlice("app.post('/api/browser/live/google-cookies'", "app.delete('/api/browser/live/google-cookies'");
  const deleteGoogle = handlerSlice("app.delete('/api/browser/live/google-cookies'", "app.get('/api/browser/live/site-cookies'");
  const postSite = handlerSlice("app.post('/api/browser/live/site-cookies'", "app.delete('/api/browser/live/site-cookies'");
  const deleteSite = handlerSlice("app.delete('/api/browser/live/site-cookies'", '// Secrets: Get stored keys');
  for (const [name, slice] of [['POST google', postGoogle], ['DELETE google', deleteGoogle], ['POST site', postSite], ['DELETE site', deleteSite]] as const) {
    assert.ok(slice.includes('sealCookieStoreIfOccupied'), `${name} must still seal`);
  }
});

await check('M3: reading the store never creates a claim (behavioural)', async () => {
  resetCookieStoreOwnersForTests();
  claimsMirror.store = null;
  await ensureCookieStoreClaimsReady();
  assert.strictEqual(getCookieStoreOwner('google'), null, 'precondition: no claim');
  assert.strictEqual(canAccessCookieStore('google', PAIRING_B), false, 'a read of an unclaimed store is refused');
  assert.strictEqual(canAccessCookieStore('google', PAIRING_B, { forImport: false }), false);
  assert.strictEqual(getCookieStoreOwner('google'), null, 'reading must not seal or claim the store');
});

// ---------------------------------------------------------------------------
// M4 — dead legacy path removed; owner reclaim; delete-then-import.
// ---------------------------------------------------------------------------
await check('M4: an unknown-sealed store is reclaimed by an OWNER pairing only — never by a cookie-less caller', async () => {
  resetCookieStoreOwnersForTests();
  claimsMirror.store = null;
  await sealCookieStoreIfOccupied('site', () => Promise.resolve({ stored: true }));
  assert.strictEqual(getCookieStoreOwnerForTests('site'), UNKNOWN_COOKIE_STORE_OWNER, 'precondition: sealed unknown');
  assert.strictEqual(tryClaimCookieStoreOwner('site', 'legacy'), false, 'a cookie-less caller must NOT reclaim a sealed store');
  assert.strictEqual(canAccessCookieStore('site', 'legacy'), false, 'a cookie-less caller must NOT use a sealed store');
  assert.strictEqual(tryClaimCookieStoreOwner('site', PAIRING_B), false, 'a non-owner pairing must NOT reclaim a sealed store');
  assert.strictEqual(getCookieStoreOwnerForTests('site'), UNKNOWN_COOKIE_STORE_OWNER, 'failed reclaims must not overwrite the seal');
  assert.strictEqual(tryClaimCookieStoreOwner('site', PAIRING_OWNER), true, 'the owner pairing reclaims by importing');
  assert.strictEqual(getCookieStoreOwnerForTests('site'), PAIRING_OWNER, 'the reclaim records the owner pairing');
  assert.strictEqual(canAccessCookieStore('site', PAIRING_B, { forImport: true }), false, 'a non-owner still cannot import into the reclaimed store');
});

await check('M4: owner delete-then-import works (the real recovery flow)', async () => {
  resetCookieStoreOwnersForTests();
  claimsMirror.store = null;
  claimCookieStoreOwner('google', PAIRING_OWNER);
  await flushCookieStoreClaimsToCloud();
  assert.strictEqual(getCookieStoreOwner('google'), PAIRING_OWNER);
  // Delete releases the claim (both stores stay independent).
  claimCookieStoreOwner('site', PAIRING_OWNER);
  releaseCookieStoreOwner('google');
  await flushCookieStoreClaimsToCloud();
  assert.strictEqual(getCookieStoreOwner('google'), null, 'delete must release the Google claim');
  assert.strictEqual(getCookieStoreOwner('site'), PAIRING_OWNER, 'delete must NOT release the site claim');
  // Re-import claims it again for the same owner.
  assert.strictEqual(tryClaimCookieStoreOwner('google', PAIRING_OWNER), true, 'the owner must be able to re-import after a delete');
  claimCookieStoreOwner('google', PAIRING_OWNER);
  assert.strictEqual(getCookieStoreOwner('google'), PAIRING_OWNER);
});

await check('M4: the UI warns to keep the cookies.txt export before any delete; the 403s say what happened (static)', () => {
  assert.ok(panelSrc.includes('মুছে ফেললে সংরক্ষিত সাইন-ইন চিরতরে যাবে'), 'the UI must warn that clearing destroys the only stored copy');
  assert.ok(panelSrc.includes('cookies.txt ফাইলটি লাগবে'), 'the UI must warn that re-import needs the cookies.txt export');
  assert.ok(panelSrc.includes('ফাইলটি রেখে দিন'), 'the UI must tell the user to keep the export file');
  assert.ok(serverSrc.includes('no longer knows which browser imported them'), 'the sealed-store 403 must say the owner record was lost');
  assert.ok(serverSrc.includes('keep that cookies.txt export'), 'the sealed-store 403 must tell the owner to keep the export');
  assert.ok(serverSrc.includes('Only the browser that first imported them'), 'the foreign-store 403 must still say which browser can import');
});

// ---------------------------------------------------------------------------
// No-cloud — file behaviour exactly as before.
// ---------------------------------------------------------------------------
await check('No-cloud: with no Firestore mirror the file behaviour is unchanged', async () => {
  setCookieStoreOwnersMirrorForTests(null);
  resetCookieStoreOwnersForTests();
  claimCookieStoreOwner('google', PAIRING_OWNER);
  assert.ok(fs.existsSync(CLAIMS_FILE), 'the claim must be on disk');
  // Simulated restart (cache dropped, file intact): the file reloads.
  dropCookieStoreOwnersCacheForTests();
  assert.strictEqual(getCookieStoreOwner('google'), PAIRING_OWNER, 'the claim must reload from the file with no cloud');
  assert.strictEqual(canAccessCookieStore('google', PAIRING_OWNER), true);
  // Seal still works with no cloud.
  await sealCookieStoreIfOccupied('site', () => Promise.resolve({ stored: true }));
  assert.strictEqual(getCookieStoreOwnerForTests('site'), UNKNOWN_COOKIE_STORE_OWNER, 'an occupied-but-unclaimed store must still seal with no cloud');
  // Restore the fake mirror for the remaining checks.
  setCookieStoreOwnersMirrorForTests(claimsMirror.mirror);
});

// ---------------------------------------------------------------------------
// H2 — session-owners + pairings survive a redeploy.
// ---------------------------------------------------------------------------
await check('H2: the pairing registry + session owners survive a redeploy', async () => {
  resetSessionOwnershipForTests();
  resetPairingRegistryForTests();
  ownersMirror.store = null;
  pairingsMirror.store = null;
  // R2-P3-S06-M1: hydrate (known-empty) before the owner claim,
  // exactly as the pair/sign-in routes do.
  await ensurePairingRegistryReady();
  registerPairing(PAIRING_OWNER);
  registerPairing(PAIRING_B);
  claimSession('session_x', PAIRING_OWNER);
  await flushSessionOwnersToCloud();
  await flushPairingRegistryToCloud();
  assert.ok(ownersMirror.store, 'session owners must be in the durable home');
  assert.ok(pairingsMirror.store, 'pairings must be in the durable home');
  assert.strictEqual(isOwnerPairing(PAIRING_OWNER), true);

  await wipeDataDir();
  resetSessionOwnershipForTests();
  resetPairingRegistryForTests();
  const ownersHydrated = await hydrateSessionOwnersFromCloud();
  const pairingsHydrated = await hydratePairingRegistryFromCloud();
  assert.strictEqual(ownersHydrated.settled, true, 'session owners must hydrate from the cloud');
  assert.strictEqual(ownersHydrated.fromCloud, true, 'session owners must come from the cloud record');
  assert.strictEqual(pairingsHydrated.settled, true, 'pairings must hydrate from the cloud');
  assert.strictEqual(pairingsHydrated.fromCloud, true, 'pairings must come from the cloud record');
  assert.strictEqual(isOwnerPairing(PAIRING_OWNER), true, 'the owner pairing must survive a redeploy');
  assert.strictEqual(isOwnerPairing(PAIRING_B), false, 'a second pairing must still not be the owner');
  // R2-P3-S16-M1: an owner pairing's claim is recorded into the
  // shared legacy pool, so the surviving owner reads 'legacy' —
  // access assertions below pin that the owner pairing (and only
  // it, besides legacy) keeps access after the redeploy.
  assert.strictEqual(getSessionOwner('session_x'), 'legacy', 'the session owner (legacy pool) must survive a redeploy');
  assert.strictEqual(ensureSessionAccess('session_x', PAIRING_OWNER), true, 'the owner keeps access');
  assert.strictEqual(ensureSessionAccess('session_x', PAIRING_B), false, 'a second pairing still cannot use the owner session');
});

// ---------------------------------------------------------------------------
// M5 — live-session owners survive a restart + re-adoption.
// ---------------------------------------------------------------------------
// Fetch stub: the worker's live-status endpoint + start + health.
const realFetch = globalThis.fetch;
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
function installWorkerStub(aliveIds: Set<string>, goneIds: Set<string>, delayMs = 0): void {
  globalThis.fetch = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/health')) return jsonResponse({ ok: true });
    if (url.includes('/api/live/start')) return jsonResponse({ sessionId: 'new-1', url: 'https://example.com' });
    const m = /\/api\/live\/([^/?]+)/.exec(url);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (goneIds.has(id)) return jsonResponse({ error: 'session_gone', code: 'session_gone' }, 404);
      if (aliveIds.has(id)) {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        return jsonResponse({ id, url: 'https://example.com' });
      }
    }
    return realFetch(input, init);
  };
}

await check('M5: live-session owners survive a restart — the owner tab is re-bound, a foreign pairing still 403s', async () => {
  resetLiveSessionOwnersForTests();
  liveMirror.store = null;
  setLiveSessionOwnerForTests('sess-1', PAIRING_OWNER);
  setLiveSessionOwnerForTests('sess-gone', PAIRING_OWNER);
  await flushLiveSessionOwnersToCloud();
  assert.ok(liveMirror.store, 'live-session owners must be in the durable home');

  // Simulated restart: data/ wiped, in-memory map dropped.
  await wipeDataDir();
  dropLiveSessionOwnersCacheForTests();
  await ensureLiveSessionOwnersReady();
  assert.strictEqual(getLiveSessionOwner('sess-1'), PAIRING_OWNER, 'the live tab owner must reload from Firestore');
  assert.strictEqual(canAccessLiveSession('sess-1', PAIRING_OWNER), true, 'the owner keeps driving the tab after a restart');
  assert.strictEqual(canAccessLiveSession('sess-1', PAIRING_B), false, 'a foreign pairing still cannot drive the tab');
  assert.strictEqual(canAccessLiveSession('sess-gone', PAIRING_OWNER), true, 'the gone session is still recorded until re-adoption probes it');
});

await check('M5: re-adoption drops the session-gone tab and keeps the surviving one', async () => {
  installWorkerStub(new Set(['sess-1']), new Set(['sess-gone']));
  const result = await readoptLiveSessions();
  assert.deepStrictEqual(result, { kept: 1, dropped: 1 }, 'one surviving tab kept, one dead tab dropped');
  assert.strictEqual(getLiveSessionOwner('sess-1'), PAIRING_OWNER, 'the surviving tab stays bound');
  assert.strictEqual(getLiveSessionOwner('sess-gone'), undefined, 'the dead tab record must be gone');
  assert.strictEqual(canAccessLiveSession('sess-1', PAIRING_OWNER), true);
});

await check('M5: re-adoption with a dead worker keeps every record (unknown never orphans a tab)', async () => {
  resetLiveSessionOwnersForTests();
  liveMirror.store = null;
  setLiveSessionOwnerForTests('sess-x', PAIRING_OWNER);
  setLiveSessionOwnerForTests('sess-y', PAIRING_OWNER);
  await flushLiveSessionOwnersToCloud();
  globalThis.fetch = () => Promise.reject(new Error('worker unreachable'));
  const result = await readoptLiveSessions();
  assert.deepStrictEqual(result, { kept: 2, dropped: 0 }, 'a worker outage must keep every record');
  assert.strictEqual(canAccessLiveSession('sess-x', PAIRING_OWNER), true);
  assert.strictEqual(canAccessLiveSession('sess-y', PAIRING_OWNER), true);
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------------------
// R2-P1-S16-L4 — a write landing mid-hydrate is merged, not clobbered.
// ---------------------------------------------------------------------------
await check('L4: a cookie claim landing during a hung hydrate survives the merge', async () => {
  const deferred = makeDeferredMirror<import('../browserWorker.ts').CookieStoreClaims>();
  setCookieStoreOwnersMirrorForTests(deferred.mirror);
  resetCookieStoreOwnersForTests();
  const now = Date.now();
  // The hydrate starts; its cloud read hangs.
  const hydrateP = hydrateCookieStoreClaimsFromCloud();
  // A claim lands while the read is in flight.
  claimCookieStoreOwner('google', PAIRING_OWNER);
  assert.strictEqual(getCookieStoreOwner('google'), PAIRING_OWNER, 'precondition: the in-boot claim is recorded');
  // The cloud answers with a record for the OTHER store only.
  deferred.release({
    updatedAtMs: now,
    data: { google: null, site: { owner: PAIRING_B, claimedAt: now - 1000 } },
  });
  const result = await hydrateP;
  assert.strictEqual(result.settled, true, 'the merge must settle');
  assert.strictEqual(
    getCookieStoreOwner('google'),
    PAIRING_OWNER,
    'the in-boot claim must survive the hydrate — the stale cloud snapshot must not overwrite it',
  );
  assert.strictEqual(
    getCookieStoreOwner('site'),
    PAIRING_B,
    'a cloud-only claim must still be adopted by the merge',
  );
  const onDisk = JSON.parse(fs.readFileSync(CLAIMS_FILE, 'utf-8')) as Record<string, { owner?: unknown } | undefined>;
  assert.strictEqual(onDisk.google?.owner, PAIRING_OWNER, 'the merged claims must be on disk');
  assert.strictEqual(onDisk.site?.owner, PAIRING_B, 'the adopted cloud-only claim must be on disk');
  // Restore the normal mirror for the remaining checks.
  setCookieStoreOwnersMirrorForTests(claimsMirror.mirror);
});

await check('L4: a live-session record landing during a hung hydrate survives the merge', async () => {
  const deferred = makeDeferredMirror<import('../browserWorker.ts').LiveSessionOwnersSnapshot>();
  setLiveSessionOwnersMirrorForTests(deferred.mirror);
  resetLiveSessionOwnersForTests();
  const now = Date.now();
  // The hydrate starts; its cloud read hangs.
  const hydrateP = hydrateLiveSessionOwnersFromCloud();
  // A live session is recorded while the read is in flight.
  setLiveSessionOwnerForTests('sess-live', PAIRING_OWNER);
  assert.strictEqual(getLiveSessionOwner('sess-live'), PAIRING_OWNER, 'precondition: the in-boot record is recorded');
  // The cloud answers with a STALE record for the same session (another
  // owner) plus a cloud-only session.
  deferred.release({
    updatedAtMs: now,
    data: {
      'sess-live': { owner: PAIRING_B, createdAtMs: now - 1000 },
      'sess-cloud': { owner: PAIRING_B, createdAtMs: now - 1000 },
    },
  });
  const result = await hydrateP;
  assert.strictEqual(result.settled, true, 'the merge must settle');
  assert.strictEqual(
    getLiveSessionOwner('sess-live'),
    PAIRING_OWNER,
    'the in-boot live record must win over the stale cloud snapshot',
  );
  assert.strictEqual(
    getLiveSessionOwner('sess-cloud'),
    PAIRING_B,
    'a cloud-only live record must still be adopted by the merge',
  );
  // Restore the normal mirror for the remaining checks.
  setLiveSessionOwnersMirrorForTests(liveMirror.mirror);
});

// ---------------------------------------------------------------------------
// L6 — cap probes run concurrently with a 5 s probe timeout.
// ---------------------------------------------------------------------------
await check('L6: three owned tabs probe concurrently — tab-open stays fast on a slow worker', async () => {
  resetLiveSessionOwnersForTests();
  liveMirror.store = null;
  setLiveSessionOwnerForTests('sess-a', PAIRING_OWNER);
  setLiveSessionOwnerForTests('sess-b', PAIRING_OWNER);
  setLiveSessionOwnerForTests('sess-c', PAIRING_OWNER);
  // Each status probe takes 500 ms: sequential would cost >= 1500 ms
  // (plus the wake); concurrent costs ~500 ms.
  installWorkerStub(new Set(['sess-a', 'sess-b', 'sess-c']), new Set(), 500);
  const started = Date.now();
  const session = await startLiveSession('https://example.com', PAIRING_OWNER);
  const elapsedMs = Date.now() - started;
  assert.strictEqual(session.id, 'new-1', 'the new tab must still open');
  assert.ok(elapsedMs < 1200, `tab-open took ${String(elapsedMs)} ms — probes must run concurrently, not sequentially (>= 1500 ms)`);
  globalThis.fetch = realFetch;
});

await check('L6: the probe uses a 5 s timeout and probes concurrently (static)', () => {
  assert.ok(workerSrc.includes('getLiveSessionStatus(sessionId, 5000)'), 'the cap probe must use a 5 s status timeout');
  assert.ok(workerSrc.includes('Promise.all('), 'liveSessionCountFor must probe owned sessions concurrently');
});

// ---------------------------------------------------------------------------
// L7 — /close and cookie-inject answer the typed pause (static).
// ---------------------------------------------------------------------------
await check('L7: /close and per-session cookie-inject answer the typed pause (static)', () => {
  const close = handlerSlice("app.post('/api/browser/live/close'", "app.get('/api/browser/live/frame'");
  assert.ok(close.includes('if (pausedResponse(res, err)) return;'), '/close must answer the typed pause');
  const inject = handlerSlice("app.post('/api/browser/live/:sessionId/cookies'", "app.get('/api/browser/live/popups'");
  assert.ok(inject.includes('if (pausedResponse(res, err)) return;'), 'cookie-inject must answer the typed pause');
});

// ---------------------------------------------------------------------------
// Validators — a malformed cloud doc reads as "no record".
// ---------------------------------------------------------------------------
await check('H2: malformed Firestore payloads validate to null (never crash, file fallback stands)', () => {
  assert.strictEqual(validateCookieStoreClaims({ google: { owner: 42 } }), null);
  assert.strictEqual(validateCookieStoreClaims({ google: { owner: 'x' }, site: { owner: 'y', claimedAt: 5 } })?.site?.owner, 'y');
  assert.strictEqual(validateCookieStoreClaims({ google: null, site: null })?.google, null);
  assert.strictEqual(validateCookieStoreClaims('nope'), null);
  assert.strictEqual(validateSessionOwners({ s1: { owner: 'a', createdAt: 1 } })?.s1.owner, 'a');
  assert.strictEqual(validateSessionOwners({ s1: { owner: 7 } }), null);
  assert.strictEqual(validatePairingRegistry({ p1: { createdAt: 1, lastSeenAt: 2, isOwner: true } })?.p1.isOwner, true);
  assert.strictEqual(validatePairingRegistry({ p1: { lastSeenAt: 2 } }), null);
  assert.strictEqual(validateLiveSessionOwners({ t1: { owner: 'a', createdAtMs: 9 } })?.t1.createdAtMs, 9);
  assert.strictEqual(validateLiveSessionOwners({ t1: { owner: '' } }), null);
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.log(`\ntest-r4-durable-registries: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.log(`FAIL: ${f}`);
  process.exit(1);
} else {
  console.log(`\ntest-r4-durable-registries: all ${String(checks)} checks passed`);
}
