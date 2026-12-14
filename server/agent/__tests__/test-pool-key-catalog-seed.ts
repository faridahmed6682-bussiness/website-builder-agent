// Per-login pool keys must seed the Gemini model chain.
//
// BUG (2026-12-06, live): after the env API keys were removed and the
// Render redeploys wiped data/, the Gemini model chain was EMPTY — every
// build turn failed with "provider error" before any call to Google, even
// though the user's per-login pool keys were found and readable (6 keys
// were selected, then each "failed" on the hardcoded fallback model
// gemini-3.8-flash). Root cause: seedConfiguredProviderModels() asked
// readProviderKeysFromStores() with no googleSub, and the Firestore pool
// branch only runs when googleSub is set — so a user whose keys live
// ONLY in their pool never seeded their provider's models.
//
// FIX: the catalog is a global model list, not a capability grant — the
// per-turn key check (an empty activePool ends the turn with the honest
// NO_PROVIDER_KEYS message, before any chain is built) is what enforces
// access. So the seeder treats a provider as configured when its keys
// exist in ANY store OR the per-login pool store is available
// (isPoolStoreAvailable). A caller without keys still fails closed with
// "no keys", never with another user's key.
//
// Proves, with no live keys and no network:
//   - with no keys anywhere and the pool store unavailable, the seeder
//     adds nothing and the Gemini chain stays empty (fail-closed);
//   - with the pool store available (test cloud handle), the configured
//     Gemini ids seed and verifyLive / getChainForTask / cheapChain all
//     return them — the turn can actually call Google;
//   - Groq seeds symmetrically (same code path, same bug);
//   - seeded chain entries carry no key material;
//   - the test-key route lets a signed-in user test their own keys while
//     anonymous callers still get the legacy-owner 403.
//
// Run: npx tsx server/agent/__tests__/test-pool-key-catalog-seed.ts (exit 0 = pass)
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

// No keys anywhere: env lists empty, Firestore creds empty (so the pool
// store is unavailable unless the test cloud handle is set). Set before
// the dynamic imports below, which read env at call time.
process.env.GEMINI_API_KEYS = '';
process.env.GEMINI_API_KEY = '';
process.env.GROQ_API_KEYS = '';
process.env.GROQ_API_KEY = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.OPENROUTER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.KEY_POOL_ENCRYPTION_KEY = 'aa'.repeat(32);

// Fake Firebase uid (test fixture only — not a real account id).
const UID = 'firebase-uid-test-00000000000000000002';

const {
  setUserKeyPoolsCloudHandleForTests,
  isPoolStoreAvailable,
} = await import('../userKeyPools.ts');

const {
  seedConfiguredProviderModels,
  verifyLive,
  getChainForTask,
  isModelLive,
} = await import('../modelChain.ts');

const { cheapChain } = await import('../llmClient.ts');

// The seeder only asks whether the pool store exists — it never reads a
// pool doc, so the fake db is never called; the override just has to exist.
const fakeDb = {};

const GEMINI_IDS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-4-hydrogen'] as const;
const GROQ_IDS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'] as const;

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

async function main(): Promise<void> {
  try {
    await check('fail-closed: no keys + pool store unavailable seeds nothing', async () => {
      assert.equal(isPoolStoreAvailable(), false);
      const added = await seedConfiguredProviderModels();
      assert.equal(added, 0);
      assert.deepEqual(verifyLive([...GEMINI_IDS]), []);
      assert.deepEqual(verifyLive([...GROQ_IDS]), []);
      assert.deepEqual(getChainForTask('coding', 'gemini', 12), []);
      assert.equal(isModelLive('gemini-3.5-flash-lite'), false);
    });

    await check('R2P1 M2: an env OpenRouter key seeds the auto-router id openrouter/free', async () => {
      const saved = process.env.OPENROUTER_API_KEYS;
      process.env.OPENROUTER_API_KEYS = 'fake-or-key';
      try {
        const added = await seedConfiguredProviderModels();
        assert.equal(added, 1, `expected only openrouter/free seeded, got ${String(added)}`);
        assert.equal(isModelLive('openrouter/free'), true, 'openrouter/free must be live once OpenRouter keys exist');
        assert.deepEqual(verifyLive(['openrouter/free']), ['openrouter/free']);
        assert.ok(getChainForTask('coding', undefined, 40).some((e) => e.model === 'openrouter/free'), 'openrouter/free must enter chains as a failover');
      } finally {
        process.env.OPENROUTER_API_KEYS = saved;
      }
    });

    await check('pool store available seeds the configured Gemini ids', async () => {
      setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID } as never);
      assert.equal(isPoolStoreAvailable(), true);
      const added = await seedConfiguredProviderModels();
      assert.ok(added > 0, `expected models seeded, got ${String(added)}`);
      assert.deepEqual(verifyLive([...GEMINI_IDS]), [...GEMINI_IDS]);
      assert.equal(isModelLive('gemini-3.5-flash-lite'), true);
      assert.equal(isModelLive('gemini-3.8-flash'), true);
      const chain = getChainForTask('coding', 'gemini', 12);
      assert.ok(chain.length > 0, 'coding chain for gemini must be non-empty');
      assert.ok(chain.every((e) => e.provider === 'gemini'), 'filtered chain must contain only gemini models');
      assert.ok(chain.some((e) => e.model === 'gemini-3.5-flash-lite'), 'chain must include gemini-3.5-flash-lite');
      const cheap = cheapChain();
      assert.ok(cheap.includes('gemini-3.5-flash-lite'), `cheap chain must include gemini-3.5-flash-lite, got ${cheap.join(', ')}`);
    });

    await check('Groq seeds symmetrically when the pool store is available', () => {
      assert.deepEqual(verifyLive([...GROQ_IDS]), [...GROQ_IDS]);
      const chain = getChainForTask('coding', 'groq', 12);
      assert.ok(chain.length > 0, 'coding chain for groq must be non-empty');
      assert.ok(chain.every((e) => e.provider === 'groq'), 'filtered chain must contain only groq models');
    });

    await check('seeded chain entries carry no key material', () => {
      for (const e of getChainForTask('coding', 'gemini', 12)) {
        const keys = Object.keys(e).sort();
        assert.deepEqual(keys, ['model', 'provider', 'score', 'tier']);
        assert.ok(!/AIza|AQ\.|sk-|gsk_/.test(JSON.stringify(e)), 'chain entry must never contain key material');
      }
    });

    await check('source: test-key route requires owner or admin-signed-in user with a pairing, anonymous still 403', async () => {
      const testDir = path.dirname(new URL(import.meta.url).pathname);
      const serverText = await fs.readFile(path.join(testDir, '..', '..', '..', 'server.ts'), 'utf-8');
      assert.ok(
        serverText.includes("if (!isOwnerRequest(req) && !(identity && identity.role === 'admin'))"),
        'test-key gate must require the legacy owner OR an admin identity for this pairing',
      );
      assert.ok(
        serverText.includes('identity = pairingId ? await getGoogleIdentity(pairingId) : null;'),
        'test-key gate must resolve the identity from this request pairing id only, never the legacy null-pairing slot',
      );
      assert.ok(
        serverText.includes("if (isGoogleIdentityReadError(err))"),
        'test-key gate must map a failed identity read to an honest 500, not a 403 and not a silent null',
      );
      assert.ok(
        !serverText.includes('if (!isOwnerRequest(req) && !googleSub)'),
        'old test-key gate (any signed-in googleSub passes) must be gone',
      );
      assert.ok(
        serverText.includes('Testing a key directly belongs to the owner'),
        'anonymous callers must still get the legacy-owner 403 message',
      );
    });

    await check('source: Google sign-in verifies before minting a pairing, with an owner-claim guard', async () => {
      const testDir = path.dirname(new URL(import.meta.url).pathname);
      const serverText = await fs.readFile(path.join(testDir, '..', '..', '..', 'server.ts'), 'utf-8');
      const verifyAt = serverText.indexOf('const profile = await verifyFirebaseIdToken(idToken);');
      // R2-P2-S07-M2: a revoked presented pairing mints a FRESH id
      // (forceNew) instead of re-storing identity under the dead id.
      const mintAt = serverText.indexOf('if (!pairingId) pairingId = setPairingIdCookie(req, res, { forceNew: presentedRevoked || accountSwitch });');
      assert.ok(verifyAt !== -1, 'sign-in must verify the Firebase ID token first');
      assert.ok(mintAt !== -1, 'sign-in must mint a pairing id when the browser presents none (pairing via /api/auth/pair is dead since the lock removal), forcing a fresh id when the presented pairing was revoked');
      assert.ok(
        verifyAt < mintAt,
        'sign-in must verify BEFORE minting the pairing cookie, so a failed sign-in leaves no fresh pairing id',
      );
      assert.ok(
        serverText.includes('storeFirebaseIdentity(pairingId, profile)'),
        'sign-in must store the verified identity under the minted pairing, not the legacy null-pairing slot',
      );
      // Merge fix (R2-P1 S07-L1 reconciliation): slice 07 made
      // registration unconditional (an unregistered browser is
      // invisible/unrevocable/unadoptable), which on its own would
      // hand isOwner to a non-admin first sign-in on an ownerless
      // registry — registerPairing claims isOwner exactly then. The
      // reconciled shape registers always but gates the CLAIM on
      // the verified identity being an admin. Pin that call, after
      // the identity store, and pin the registry side honouring it:
      // the isOwner assignment must be behind claimOwnerIfNone.
      // R2-P3-S06-M1: the claim additionally waits for a KNOWN
      // registry (hydrate settled), not just an admin identity.
      const registerAt = serverText.indexOf("registerPairing(pairingId, { claimOwnerIfNone: registryKnown && identity.role === 'admin' });");
      assert.ok(registerAt !== -1, 'sign-in must register the pairing with the owner claim gated on the verified identity being an admin');
      assert.ok(
        registerAt > serverText.indexOf('storeFirebaseIdentity(pairingId, profile)'),
        'registration (and any owner claim) must follow storing the verified identity, never precede verification',
      );
      assert.ok(
        !serverText.includes("if (getOwnerPairingIds().length > 0 || identity.role === 'admin')"),
        'the old owner-exists/admin registration guard must stay gone — registration itself is unconditional now (S07-L1)',
      );
      const registryText = await fs.readFile(path.join(testDir, '..', 'pairingRegistry.ts'), 'utf-8');
      assert.ok(
        registryText.includes('if (claimOwnerIfNone && noLiveOwner)'),
        'registerPairing must claim isOwner only when claimOwnerIfNone allows it and no live owner exists',
      );
      assert.ok(
        !/if \(noLiveOwner\) \{\s*\n\s*rec\.isOwner = true;/.test(registryText),
        'registerPairing must not claim isOwner on an ownerless registry without the claimOwnerIfNone gate',
      );
      assert.ok(
        !serverText.includes('signInWithFirebaseIdToken(idToken, resolvePairingId(req))'),
        'sign-in must not pass the raw (possibly null) pairing id through anymore',
      );
    });
  } finally {
    setUserKeyPoolsCloudHandleForTests(null);
  }

  if (failures.length > 0) {
    console.error(`\ntest-pool-key-catalog-seed: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-pool-key-catalog-seed: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
