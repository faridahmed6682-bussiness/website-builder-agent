// Pool-read failure surfacing (F12 — NO-API-KEY-TURN-AUDIT.md §F12).
//
// A transient Firestore pool-read failure must NEVER be reported as "no
// keys" — that lie is what the 2026-12-06 live incident was (the first
// pool read after boot failed and the turn said "no API key added" for a
// pool holding keys). The turn path is honest (readPool retries, then
// throws coded KEY_POOL_READ_FAILED; hasAnyRouterKey / listRouterKeys
// propagate it), and the three F12 swallows are fixed in production:
//
//   (a) Keys-tab list — server/router/keys.ts routerKeyStatus does NOT
//       catch the pool read: a failing pool throws the coded error
//       instead of listing as if no pool keys existed.
//   (b) Model-chain key listing — server/agent/modelChain.ts
//       readProviderKeysFromStores propagates the coded throw instead
//       of seeding / listing as if the pool were empty.
//   (c) Intent gate — server/agent/intentGate.ts classifyWithFastModel
//       rethrows the coded pool failure instead of swallowing it as
//       'task' (a non-pool router error still falls back to 'task').
//
// Every check here is a HARD check (R2-P3-S29-L1): these behaviours
// have landed, so a regression fails the file — there is no soft-skip
// path left to hide behind.
//
// Landed fix shapes pinned below:
//   A1. Keys-tab: routerKeyStatus THROWS the coded
//       KEY_POOL_READ_FAILED error on a failing pool read.
//   A2. Model-chain: listProviderKeys / readGeminiKeysFromStores
//       THROW the coded error (propagate readPoolKeysForCall),
//       instead of returning the env-only list.
//   A3. Intent-gate: classifyWithFastModel rethrows the coded
//       KEY_POOL_READ_FAILED error.
//   A4. The seeder is NOT part of the fix: seedConfiguredProviderModels
//       reads no pool doc (it calls readProviderKeysFromStores with no
//       googleSub and only asks isPoolStoreAvailable), so a failing pool
//       read must not unseed the catalog — pinned as a hard check.
//   A5. Retry timing: a failing pool read costs ~1.05 s (150+300+600 ms
//       backoff, 4 attempts); hasAnyRouterKey tries all 3 providers,
//       routerKeyStatus lists all 3, so the probes take ~3.2 s each.
//
// Run: npx tsx server/agent/__tests__/test-pool-failure-surfacing.ts (exit 0 = pass)
// No live keys, no live Firestore, no network: a FakeFirestore stands in
// for the Admin SDK handle; one instance throws on every doc read, one
// is healthy. No key VALUE is ever asserted (only counts / ids / codes).
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolated tmp cwd before the dynamic imports below: router/modelChain
// modules pin data/ (and .secrets.json) from process.cwd() at import
// time, so a dev checkout's real dashboard keys / key-state must never
// leak into — or be written by — this run.
const TMP_CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-failure-surfacing-'));
process.chdir(TMP_CWD);

// No keys anywhere: env lists empty, Firestore creds empty (so the pool
// store is available only through the test cloud handle). Set before the
// dynamic imports below.
process.env.GEMINI_API_KEYS = '';
process.env.GEMINI_API_KEY = '';
process.env.GROQ_API_KEYS = '';
process.env.GROQ_API_KEY = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.OPENROUTER_API_KEY = '';
process.env.FREE_LLM_API_URL = '';
process.env.FREE_LLM_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
// Test-only encryption key (64 hex chars) — not a real secret.
process.env.KEY_POOL_ENCRYPTION_KEY = 'aa'.repeat(32);
// Decision-1 fast path off: classifyWithFastModel must reach the
// chatOnce/router path deterministically, with no Decision-API call.
process.env.GEMINI_DECISION_ENABLED = '0';

// Fake Firebase uid (test fixture only — not a real account id).
const UID = 'firebase-uid-test-00000000000000000003';
// Fake pool key value (test fixture only — not a real key).
const FAKE_GEMINI_KEY = 'AIzaFakeTestKey0123456789abcdef';

type AnyRecord = Record<string, unknown>;

class FakeSnapshot {
  constructor(private readonly dataObj: AnyRecord | null) {}
  get exists(): boolean {
    return this.dataObj !== null;
  }
  data(): AnyRecord | null {
    return this.dataObj ? JSON.parse(JSON.stringify(this.dataObj)) : null;
  }
}

class FakeDocRef {
  constructor(
    private readonly store: Map<string, AnyRecord>,
    private readonly path: string,
    private readonly failReads: boolean,
  ) {}
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.store, `${this.path}/${name}`, this.failReads);
  }
  async get(): Promise<FakeSnapshot> {
    if (this.failReads) throw new Error('Firestore unavailable (test double)');
    return new FakeSnapshot(this.store.get(this.path) ?? null);
  }
  async set(data: AnyRecord, _options?: { merge?: boolean }): Promise<void> {
    this.store.set(this.path, JSON.parse(JSON.stringify(data)));
  }
  async delete(): Promise<void> {
    this.store.delete(this.path);
  }
}

class FakeCollectionRef {
  constructor(
    private readonly store: Map<string, AnyRecord>,
    private readonly path: string,
    private readonly failReads: boolean,
  ) {}
  doc(id: string): FakeDocRef {
    return new FakeDocRef(this.store, `${this.path}/${id}`, this.failReads);
  }
}

class FakeFirestore {
  readonly store = new Map<string, AnyRecord>();
  constructor(private readonly failReads: boolean = false) {}
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.store, name, this.failReads);
  }
}

const {
  setUserKeyPoolsCloudHandleForTests,
  isPoolStoreAvailable,
  isKeyPoolReadFailed,
  KEY_POOL_READ_FAILED_CODE,
  addKeysToPool,
  readPool,
  listMaskedPool,
  readPoolKeysForCall,
} = await import('../userKeyPools.ts');

const { routerKeyStatus, listRouterKeys } = await import('../../router/keys.ts');
const { listProviderKeys, readGeminiKeysFromStores, seedConfiguredProviderModels } = await import('../modelChain.ts');
const { classifyWithFastModel } = await import('../intentGate.ts');

const failingDb = new FakeFirestore(true);
const healthyDb = new FakeFirestore(false);

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  const started = Date.now();
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    console.log(`  [${String(((Date.now() - started) / 1000).toFixed(1))}s] ${name}`);
  }
}

/** True when the thrown value is the coded pool-read failure. */
function isPoolReadFailed(err: unknown): boolean {
  if (isKeyPoolReadFailed(err)) return true;
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === KEY_POOL_READ_FAILED_CODE;
}

async function main(): Promise<void> {
  try {
    // -- Healthy control first: the doubles can tell failure from empty.
    setUserKeyPoolsCloudHandleForTests({ db: healthyDb as never, uid: UID } as never);

    await check('control: genuinely empty healthy pool reads as [] (not a throw)', async () => {
      assert.deepEqual(await readPoolKeysForCall(UID, 'gemini'), []);
      assert.deepEqual(await listMaskedPool(UID, 'gemini'), []);
      assert.equal(await readPool(UID, 'gemini'), null);
    });

    await check('control: healthy pool with one key reads back through the call path', async () => {
      const added = await addKeysToPool(UID, 'gemini', [{ key: FAKE_GEMINI_KEY, name: 'main' }]);
      assert.equal(added.added.length, 1);
      const rows = await readPoolKeysForCall(UID, 'gemini');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].apiKey, FAKE_GEMINI_KEY);
      assert.equal(rows[0].provider, 'gemini');
      const masked = await listMaskedPool(UID, 'gemini');
      assert.equal(masked.length, 1);
      assert.ok(!JSON.stringify(masked).includes(FAKE_GEMINI_KEY), 'masked list must never carry the key value');
    });

    // -- From here the pool read FAILS (transient Firestore outage).
    setUserKeyPoolsCloudHandleForTests({ db: failingDb as never, uid: UID } as never);
    assert.equal(isPoolStoreAvailable(), true, 'store is configured (test handle set) even though reads fail');

    await check('primitive: readPool throws coded KEY_POOL_READ_FAILED after retries (never silent null)', async () => {
      let thrown: unknown;
      try {
        await readPool(UID, 'gemini');
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown !== undefined, 'readPool must throw on a failing read, not return null');
      assert.ok(isPoolReadFailed(thrown), `thrown error must carry code ${KEY_POOL_READ_FAILED_CODE}`);
      assert.equal(isKeyPoolReadFailed(new Error('plain')), false, 'helper must not match a plain error');
    });

    await check('primitive: readPoolKeysForCall throws coded KEY_POOL_READ_FAILED (never [] for a failing pool)', async () => {
      let thrown: unknown;
      try {
        await readPoolKeysForCall(UID, 'gemini');
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown !== undefined, 'call-path read must throw on a failing read, not return []');
      assert.ok(isPoolReadFailed(thrown), `thrown error must carry code ${KEY_POOL_READ_FAILED_CODE}`);
    });

    await check('primitive: listMaskedPool throws coded KEY_POOL_READ_FAILED (the listing-path pool read is honest)', async () => {
      let thrown: unknown;
      try {
        await listMaskedPool(UID, 'gemini');
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown !== undefined, 'masked list must throw on a failing read, not return []');
      assert.ok(isPoolReadFailed(thrown), `thrown error must carry code ${KEY_POOL_READ_FAILED_CODE}`);
    });

    await check('router: listRouterKeys throws coded KEY_POOL_READ_FAILED on a failing pool (gate input is honest)', async () => {
      let thrown: unknown;
      try {
        await listRouterKeys('gemini', { googleSub: UID });
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown !== undefined, 'listRouterKeys must throw on a failing pool read');
      assert.ok(isPoolReadFailed(thrown), `thrown error must carry code ${KEY_POOL_READ_FAILED_CODE}`);
    });

    await check('seeder: a failing pool read does NOT unseed the catalog (seeder reads no pool doc)', async () => {
      // Pool store is available (handle set) but every read fails; the
      // seeder only asks isPoolStoreAvailable, so the configured ids
      // must still seed — the catalog is global, not a capability grant.
      const added = await seedConfiguredProviderModels();
      assert.ok(added > 0, `expected configured models seeded, got ${String(added)}`);
    });

    // -- F12 (a): Keys-tab list -------------------------------------------
    await check('F12a Keys-tab: routerKeyStatus throws coded KEY_POOL_READ_FAILED on a failing pool', async () => {
      let thrown: unknown;
      try {
        await routerKeyStatus(undefined, UID);
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown !== undefined, 'routerKeyStatus must throw on a failing pool read, not return a list with no pool rows');
      assert.ok(isPoolReadFailed(thrown), `thrown error must carry code ${KEY_POOL_READ_FAILED_CODE}`);
    });

    // -- F12 (b): model-chain key listing ----------------------------------
    await check('F12b model-chain: listProviderKeys/readGeminiKeysFromStores throw coded on a failing pool', async () => {
      for (const [label, run] of [
        ['listProviderKeys(gemini)', () => listProviderKeys('gemini', undefined, { googleSub: UID })],
        ['listProviderKeys(groq)', () => listProviderKeys('groq', undefined, { googleSub: UID })],
        ['readGeminiKeysFromStores', () => readGeminiKeysFromStores(undefined, { googleSub: UID })],
      ] as const) {
        let thrown: unknown;
        try {
          await run();
        } catch (err) {
          thrown = err;
        }
        assert.ok(thrown !== undefined, `${label} must throw on a failing pool read, not list the pool as empty`);
        assert.ok(isPoolReadFailed(thrown), `${label} thrown error must carry code ${KEY_POOL_READ_FAILED_CODE}`);
      }
    });

    // -- F12 (c): intent gate ----------------------------------------------
    await check('intent-gate: a NON-pool router error still falls back to task (NO_PROVIDER_KEYS, no uid, no keys)', async () => {
      // No googleSub, no keys anywhere: the router throws NO_PROVIDER_KEYS
      // (not a pool failure) and the gate must keep its safe default.
      const label = await classifyWithFastModel('build me a website', undefined, undefined);
      assert.equal(label, 'task');
    });

    await check('F12c intent-gate: classifyWithFastModel rethrows KEY_POOL_READ_FAILED (never swallows as task)', async () => {
      let thrown: unknown;
      try {
        await classifyWithFastModel('build me a website', undefined, UID);
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown !== undefined, 'classifyWithFastModel must rethrow on a failing pool read, not return task');
      assert.ok(isPoolReadFailed(thrown), `thrown error must carry code ${KEY_POOL_READ_FAILED_CODE}`);
    });
  } finally {
    setUserKeyPoolsCloudHandleForTests(null);
  }

  if (failures.length > 0) {
    console.error(`\ntest-pool-failure-surfacing: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-pool-failure-surfacing: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
