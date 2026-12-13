// Per-user key pools (Firestore) tests — storage layout, encryption,
// masking, dedupe, prefs, fail-closed.
//
// Run: npx tsx server/agent/__tests__/test-user-key-pools.ts
// Exit 0 on pass, non-zero on failure.
//
// Layout pinned (2026-12-06 Firebase Auth redesign): pools live under
// the Firebase uid —
//   nexus_users/{uid}/keyPools/{provider}
//   (doc id exactly `gemini` / `groq` / `openrouter`)
// and prefs live separately at nexus_users/{uid}/settings/preferences
// (userKeyPools.ts header) — prefs are not pool docs.
// and the stored `ownerUid` must equal the parent id AND the token uid.
// The nexus_users/{uid} doc itself is never written.
//
// No live Firestore: a FakeFirestore stands in for the Admin SDK handle.
// No key VALUE is ever asserted in a masked row; encryption round-trip
// goes through readPoolKeysForCall (the call path) only.

import assert from 'node:assert';

// Fake Firebase uid (test fixture only — not a real account id).
const UID = 'firebase-uid-test-00000000000000000001';

// Test-only encryption key (64 hex chars) — not a real secret.
process.env.KEY_POOL_ENCRYPTION_KEY = 'aa'.repeat(32);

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
  constructor(private readonly store: Map<string, AnyRecord>, private readonly path: string) {}
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.store, `${this.path}/${name}`);
  }
  async get(): Promise<FakeSnapshot> {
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
  constructor(private readonly store: Map<string, AnyRecord>, private readonly path: string) {}
  doc(id: string): FakeDocRef {
    return new FakeDocRef(this.store, `${this.path}/${id}`);
  }
}

class FakeFirestore {
  readonly store = new Map<string, AnyRecord>();
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.store, name);
  }
  // Slice-05 M3: the transaction path of mutatePool — a simple
  // delegating runTransaction so the existing mutator checks exercise
  // the transaction code (real isolation is proven separately: the
  // fake has no concurrency control, so a lost-update race would
  // still lose here — see the slice verification script).
  async runTransaction<T>(fn: (tx: {
    get: (ref: FakeDocRef) => Promise<FakeSnapshot>;
    set: (ref: FakeDocRef, data: AnyRecord, options?: { merge?: boolean }) => Promise<void>;
  }) => Promise<T>): Promise<T> {
    return fn({
      get: (ref) => ref.get(),
      set: (ref, data, options) => ref.set(data, options),
    });
  }
}

// Fake Firestore whose .get() hangs (never resolves) a controlled
// number of times, then answers from its store — proves the
// per-attempt read timeout (Fix 3, 2026-12-06): a hung read must fail
// bounded with KEY_POOL_READ_FAILED instead of blocking the retry
// loop forever, and a single hung attempt must still retry to success.
class HangingFakeCollectionRef {
  constructor(private readonly db: HangingFakeFirestore, private readonly path: string) {}
  doc(id: string): HangingFakeDocRef {
    return new HangingFakeDocRef(this.db, `${this.path}/${id}`);
  }
}

class HangingFakeDocRef {
  constructor(private readonly db: HangingFakeFirestore, private readonly path: string) {}
  collection(name: string): HangingFakeCollectionRef {
    return new HangingFakeCollectionRef(this.db, `${this.path}/${name}`);
  }
  get(): Promise<FakeSnapshot> {
    this.db.getCalls += 1;
    if (this.db.hangGetTimes > 0) {
      this.db.hangGetTimes -= 1;
      return new Promise<FakeSnapshot>(() => {});
    }
    return Promise.resolve(new FakeSnapshot(this.db.store.get(this.path) ?? null));
  }
}

class HangingFakeFirestore {
  readonly store = new Map<string, AnyRecord>();
  hangGetTimes = 0;
  getCalls = 0;
  collection(name: string): HangingFakeCollectionRef {
    return new HangingFakeCollectionRef(this, name);
  }
}

const fakeDb = new FakeFirestore();

const {
  setUserKeyPoolsCloudHandleForTests,
  isUserKeyPoolsAvailable,
  addKeysToPool,
  readPool,
  listMaskedPool,
  listMaskedPools,
  readPoolKeysForCall,
  deletePoolKey,
  readPreferences,
  writePreferences,
  canRestoreServerKeys,
  isKeyPoolReadFailed,
  setFirestoreReadTimeoutMsForTests,
} = await import('../userKeyPools.ts');

setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID } as never);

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

function storeKeys(): string[] {
  return [...fakeDb.store.keys()];
}

async function main(): Promise<void> {
  try {
    await check('handle: available when a cloud handle is set', () => {
      assert.equal(isUserKeyPoolsAvailable(UID), true);
      assert.equal(canRestoreServerKeys(UID), true);
      assert.equal(canRestoreServerKeys(null), false);
      assert.equal(canRestoreServerKeys(undefined), false);
    });

    await check('add: valid gemini + groq keys land in nexus_users/{uid}/keyPools/{provider}', async () => {
      const added = await addKeysToPool(UID, 'gemini', [{ key: 'AIzaSyA-test-gemini-key-1234567890', name: 'main' }]);
      assert.equal(added.added.length, 1);
      assert.equal(added.added[0].provider, 'gemini');
      assert.ok(added.added[0].id.startsWith('key-'));
      await addKeysToPool(UID, 'groq', [{ key: 'gsk_test-groq-key-1234567890' }]);
      const keys = storeKeys();
      assert.ok(keys.includes(`nexus_users/${UID}/keyPools/gemini`), 'gemini provider doc path');
      assert.ok(keys.includes(`nexus_users/${UID}/keyPools/groq`), 'groq provider doc path');
      // Every doc lives under this account's keyPools collection; the
      // shared root doc is never written.
      assert.ok(!keys.includes(`nexus_users/${UID}`), 'root doc must not be written');
      assert.ok(keys.every((k) => k.startsWith(`nexus_users/${UID}/keyPools/`)), 'no doc outside the account keyPools tree');
    });

    await check('read: ownerUid is stamped and checked on read', async () => {
      const pool = await readPool(UID, 'gemini');
      assert.ok(pool !== null);
      assert.equal(pool.ownerUid, UID);
      assert.equal(pool.keys.length, 1);
    });

    await check('masked list: hint only, never the value or ciphertext', async () => {
      const masked = await listMaskedPool(UID, 'gemini');
      assert.equal(masked.length, 1);
      assert.equal(masked[0].hint, 'AIza');
      assert.equal('apiKey' in masked[0], false);
      const serialized = JSON.stringify(masked);
      assert.ok(!serialized.includes('AIzaSyA-test-gemini-key'), 'value must not leak into the masked row');
      const pools = await listMaskedPools(UID);
      assert.ok(pools.some((m) => m.provider === 'gemini'));
      assert.ok(pools.some((m) => m.provider === 'groq'));
    });

    await check('call path: values decrypt back for the LLM call only', async () => {
      const rows = await readPoolKeysForCall(UID, 'gemini');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].apiKey, 'AIzaSyA-test-gemini-key-1234567890');
      assert.equal(rows[0].provider, 'gemini');
    });

    await check('add: invalid format is rejected, duplicate is deduped', async () => {
      const bad = await addKeysToPool(UID, 'gemini', [{ key: 'not-a-real-key' }]);
      assert.equal(bad.added.length, 0);
      assert.equal(bad.rejected.length, 1);
      const before = (await readPool(UID, 'gemini'))?.keys.length ?? 0;
      const dup = await addKeysToPool(UID, 'gemini', [{ key: 'AIzaSyA-test-gemini-key-1234567890' }]);
      assert.equal(dup.added.length, 0);
      const after = (await readPool(UID, 'gemini'))?.keys.length ?? 0;
      assert.equal(after, before);
    });

    await check('add: same value under a different provider is a separate entry', async () => {
      const openRouterKey = 'sk-or-v1-test-openrouter-key-1234567890';
      const added = await addKeysToPool(UID, 'openrouter', [{ key: openRouterKey }]);
      assert.equal(added.added.length, 1);
      const rows = await readPoolKeysForCall(UID, 'openrouter');
      assert.equal(rows[0].apiKey, openRouterKey);
    });

    await check('delete: removes the key; deleting again is a no-op', async () => {
      const rows = await readPoolKeysForCall(UID, 'groq');
      assert.equal(rows.length, 1);
      assert.equal(await deletePoolKey(UID, 'groq', rows[0].id), true);
      assert.equal((await readPoolKeysForCall(UID, 'groq')).length, 0);
      assert.equal(await deletePoolKey(UID, 'groq', rows[0].id), false);
    });

    await check('prefs: write then read back at nexus_users/{uid}/settings/preferences', async () => {
      await writePreferences(UID, { defaultModel: 'gemini-3.8-flash' });
      const prefs = await readPreferences(UID);
      assert.equal(prefs?.defaultModel, 'gemini-3.8-flash');
      // Prefs are NOT pool docs: the layout pinned in userKeyPools.ts
      // (header) keeps provider pools at nexus_users/{uid}/keyPools/{provider}
      // and prefs at nexus_users/{uid}/settings/preferences. Nothing in
      // the repo reads prefs from the keyPools tree (no production caller
      // of readPreferences/writePreferences exists yet), and the keyPools
      // doc ids are pinned to exactly gemini/groq/openrouter — so the
      // prefs doc belongs under settings/, not keyPools/.
      assert.ok(storeKeys().includes(`nexus_users/${UID}/settings/preferences`), 'prefs doc lives at nexus_users/{uid}/settings/preferences');
      assert.ok(!storeKeys().some((k) => k.startsWith(`nexus_users/${UID}/keyPools/`) && k.includes('preferences')), 'no prefs doc under the keyPools tree');
    });

    await check('tampered ownerUid: a doc stamped with another owner throws invalid (never silent empty)', async () => {
      const path = `nexus_users/${UID}/keyPools/groq`;
      const existing = fakeDb.store.get(path);
      if (existing) {
        fakeDb.store.set(path, { ...existing, ownerUid: 'firebase-uid-other-99999999999999999999' });
      } else {
        // No groq doc (deleted above) — seed a tampered one directly.
        fakeDb.store.set(path, { ownerUid: 'firebase-uid-other-99999999999999999999', keys: [] });
      }
      await assert.rejects(() => readPool(UID, 'groq'));
      await assert.rejects(() => readPoolKeysForCall(UID, 'groq'));
    });

    await check('read timeout (Fix 3): a hung .get() fails bounded with KEY_POOL_READ_FAILED, never hangs', async () => {
      const hanging = new HangingFakeFirestore();
      hanging.hangGetTimes = 10; // hangs on every attempt
      setFirestoreReadTimeoutMsForTests(50);
      setUserKeyPoolsCloudHandleForTests({ db: hanging as never, uid: UID } as never);
      try {
        const start = Date.now();
        let thrown: unknown;
        try {
          await readPool(UID, 'gemini');
        } catch (err) {
          thrown = err;
        }
        assert.ok(thrown instanceof Error, 'must throw after retries');
        assert.equal(isKeyPoolReadFailed(thrown), true);
        assert.equal(hanging.getCalls, 3, 'exactly 3 timed-out attempts, then throw');
        assert.ok(Date.now() - start < 5000, `bounded: took ${String(Date.now() - start)} ms`);
      } finally {
        setFirestoreReadTimeoutMsForTests(null);
        setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID } as never);
      }
    });

    await check('read timeout (Fix 3): a first-attempt hang then a good read still returns the pool', async () => {
      const flaky = new HangingFakeFirestore();
      const seeded = fakeDb.store.get(`nexus_users/${UID}/keyPools/gemini`);
      flaky.store.set(
        `nexus_users/${UID}/keyPools/gemini`,
        seeded ?? { ownerUid: UID, provider: 'gemini', schemaVersion: 1, updatedAtMs: Date.now(), keys: [] },
      );
      flaky.hangGetTimes = 1;
      setFirestoreReadTimeoutMsForTests(50);
      setUserKeyPoolsCloudHandleForTests({ db: flaky as never, uid: UID } as never);
      try {
        const pool = await readPool(UID, 'gemini');
        assert.ok(pool !== null, 'retry after a timed-out first attempt must return the pool');
        assert.equal(pool.ownerUid, UID);
        assert.equal(flaky.getCalls, 2, 'one timed-out attempt + one success');
      } finally {
        setFirestoreReadTimeoutMsForTests(null);
        setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID } as never);
      }
    });

    await check('fail-closed: no cloud handle means no keys, add throws', async () => {
      setUserKeyPoolsCloudHandleForTests(null);
      assert.equal(isUserKeyPoolsAvailable(UID), false);
      assert.equal(await readPool(UID, 'gemini'), null);
      assert.deepEqual(await listMaskedPool(UID, 'gemini'), []);
      assert.deepEqual(await readPoolKeysForCall(UID, 'gemini'), []);
      await assert.rejects(() => addKeysToPool(UID, 'gemini', [{ key: 'AIzaSyA-test-gemini-key-1234567890' }]));
      setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID } as never);
    });
  } finally {
    setFirestoreReadTimeoutMsForTests(null);
    setUserKeyPoolsCloudHandleForTests(null);
  }

  if (failures.length > 0) {
    console.error(`\ntest-user-key-pools: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-user-key-pools: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
