// Per-user key pool ISOLATION tests — cross-account invisibility,
// tampered ownerUid, no-uid fail-closed, independent health state.
//
// Run: npx tsx server/agent/__tests__/test-user-key-pools-isolation.ts
// Exit 0 on pass, non-zero on failure.
//
// Two accounts (UID_A / UID_B) share one FakeFirestore (same as
// test-user-key-pools.ts) but use different cloud handles — the module
// only serves the handle's uid, and every doc is checked against
// ownerUid. A key value held by BOTH accounts must decrypt for both,
// and disabling it for one must leave the other usable (namespaced
// keyState — same value, two uids, two entries).

import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

// Fake Firebase uids (test fixtures only — not real account ids).
const UID_A = 'firebase-uid-aaa-00000000000000000001';
const UID_B = 'firebase-uid-bbb-00000000000000000002';
const SHARED_VALUE = 'AIzaSyA-shared-value-both-accounts-1234567890';

// Test-only encryption key (64 hex chars) — not a real secret.
process.env.KEY_POOL_ENCRYPTION_KEY = 'bb'.repeat(32);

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

const fakeDb = new FakeFirestore();

const pools = await import('../userKeyPools.ts');
const keyState = await import('../keyState.ts');
const pairingRegistry = await import('../pairingRegistry.ts');
pairingRegistry.registerPairing('owner-pairing-test', { claimOwnerIfNone: true });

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

function useHandle(uid: string | null): void {
  pools.setUserKeyPoolsCloudHandleForTests(
    uid === null ? null : ({ db: fakeDb as never, uid } as never),
  );
}

const KEY_STATE_FILE = path.resolve(process.cwd(), 'data', 'key-state.json');
let keyStateBackup: Buffer | null = null;
try {
  keyStateBackup = await fs.readFile(KEY_STATE_FILE);
} catch {
  keyStateBackup = null;
}

async function main(): Promise<void> {
  try {
    await check('setup: A adds a key; B sees nothing', async () => {
      useHandle(UID_A);
      await pools.addKeysToPool(UID_A, 'gemini', [{ key: 'AIzaSyA-only-account-a-1234567890' }]);
      useHandle(UID_B);
      assert.deepEqual(await pools.listMaskedPool(UID_B, 'gemini'), []);
      assert.deepEqual(await pools.readPoolKeysForCall(UID_B, 'gemini'), []);
      assert.equal(await pools.readPool(UID_B, 'gemini'), null);
      // B cannot delete A's key either.
      useHandle(UID_A);
      const aRows = await pools.readPoolKeysForCall(UID_A, 'gemini');
      assert.equal(aRows.length, 1);
      useHandle(UID_B);
      assert.equal(await pools.deletePoolKey(UID_B, 'gemini', aRows[0].id), false);
      useHandle(UID_A);
      assert.equal((await pools.readPoolKeysForCall(UID_A, 'gemini')).length, 1);
    });

    await check('wrong-uid call through another account\'s handle fails closed', async () => {
      useHandle(UID_A);
      assert.equal(await pools.readPool(UID_B, 'gemini'), null);
      assert.deepEqual(await pools.listMaskedPool(UID_B, 'gemini'), []);
      assert.deepEqual(await pools.readPoolKeysForCall(UID_B, 'gemini'), []);
      await assert.rejects(() => pools.addKeysToPool(UID_B, 'gemini', [{ key: 'AIzaSyA-only-account-a-1234567890' }]));
      useHandle(UID_B);
      assert.equal(await pools.readPool(UID_A, 'gemini'), null);
    });

    await check('tampered ownerUid: A doc re-stamped with B throws invalid for A', async () => {
      const docPath = `nexus_users/${UID_A}/keyPools/gemini`;
      const doc = fakeDb.store.get(docPath);
      assert.ok(doc, 'A gemini doc exists');
      fakeDb.store.set(docPath, { ...doc, ownerUid: UID_B });
      useHandle(UID_A);
      await assert.rejects(() => pools.readPool(UID_A, 'gemini'));
      await assert.rejects(() => pools.readPoolKeysForCall(UID_A, 'gemini'));
      // And B must not gain A's keys through the tampered stamp either
      // (the doc path is under A's uid, and B reads only B's path).
      useHandle(UID_B);
      assert.deepEqual(await pools.readPoolKeysForCall(UID_B, 'gemini'), []);
      // Restore the stamp for later checks.
      fakeDb.store.set(docPath, { ...doc, ownerUid: UID_A });
    });

    await check('no uid: every pool op fails closed', async () => {
      useHandle(null);
      assert.equal(await pools.readPool(null as never, 'gemini'), null);
      assert.deepEqual(await pools.listMaskedPool(null as never, 'gemini'), []);
      assert.deepEqual(await pools.readPoolKeysForCall(null as never, 'gemini'), []);
      await assert.rejects(() => pools.addKeysToPool(null as never, 'gemini', [{ key: 'AIzaSyA-only-account-a-1234567890' }]));
      assert.equal(pools.canRestoreServerKeys(null), false);
      assert.equal(pools.canRestoreServerKeys(undefined), false);
      assert.equal(pools.canRestoreServerKeys(''), false);
    });

    await check('shared value: both accounts decrypt it independently', async () => {
      useHandle(UID_A);
      await pools.addKeysToPool(UID_A, 'gemini', [{ key: SHARED_VALUE }]);
      useHandle(UID_B);
      await pools.addKeysToPool(UID_B, 'gemini', [{ key: SHARED_VALUE }]);
      assert.equal((await pools.readPoolKeysForCall(UID_B, 'gemini')).length, 1);
      useHandle(UID_A);
      const aRows = await pools.readPoolKeysForCall(UID_A, 'gemini');
      assert.ok(aRows.some((r) => r.apiKey === SHARED_VALUE));
    });

    await check('keyState: disabling the shared value for A leaves B usable', async () => {
      keyState.resetKeyStateCacheForTests();
      await keyState.disableKey('gemini', SHARED_VALUE, 'test: A disabled', UID_A);
      assert.equal(await keyState.isKeyUsable('gemini', SHARED_VALUE, UID_A), false);
      assert.equal(await keyState.isKeyUsable('gemini', SHARED_VALUE, UID_B), true);
      assert.equal(await keyState.isKeyUsable('gemini', SHARED_VALUE), true);
      // A success for B must not touch A's entry.
      await keyState.recordKeySuccess('gemini', SHARED_VALUE, {}, UID_B);
      assert.equal(await keyState.isKeyUsable('gemini', SHARED_VALUE, UID_A), false);
      assert.equal(await keyState.isKeyUsable('gemini', SHARED_VALUE, UID_B), true);
      await keyState.enableKey('gemini', SHARED_VALUE, UID_A);
      assert.equal(await keyState.isKeyUsable('gemini', SHARED_VALUE, UID_A), true);
    });

    await check('legacy claiming: claims only the caller pairing\'s unstamped keys', () => {
      const result = pools.claimLegacyKeysForGoogleSub(
        [
          { provider: 'gemini', apiKey: 'AIzaSyA-legacy-a-1234567890', addedBy: 'legacy' },
          { provider: 'gemini', apiKey: 'AIzaSyA-legacy-b-1234567890', addedBy: 'pairing-b' },
          { provider: 'gemini', apiKey: 'AIzaSyA-legacy-a2-1234567890' },
        ],
        UID_A,
        'owner-pairing-test',
      );
      assert.equal(result.claimedCount, 2);
      // B02-H1: bare legacy claims nothing.
      assert.equal(pools.claimLegacyKeysForGoogleSub(
        [{ provider: 'gemini', apiKey: 'AIzaSy-legacy-x', addedBy: 'legacy' }], UID_A, 'legacy',
      ).claimedCount, 0);
      // The claim stamp lives on `googleSub` — the canonical key-record
      // field (see LegacyKeyStamp in userKeyPools.ts and every
      // isStoreKeyVisibleToOwner / loadSecrets consumer). `googleUid`
      // never exists on a key record, so asserting on it always fails.
      const claimed = result.claimed as Array<{ apiKey: string; addedBy?: string | null; googleSub?: string | null }>;
      assert.ok(claimed.every((k) => k.googleSub === UID_A || k.addedBy === 'pairing-b'));
      const bKey = claimed.find((k) => k.apiKey.includes('legacy-b'));
      assert.equal(bKey?.googleSub, undefined);
    });

    await check('legacy claiming: a bucket already claimed by A is claimed by exactly one account', () => {
      const first = pools.claimLegacyKeysForGoogleSub(
        [
          { provider: 'gemini', apiKey: 'AIzaSyA-legacy-a-1234567890', addedBy: 'legacy' },
          { provider: 'gemini', apiKey: 'AIzaSyA-legacy-a2-1234567890' },
        ],
        UID_A,
        'owner-pairing-test',
      );
      assert.equal(first.claimedCount, 2);
      // B claiming the same (now A-stamped) bucket claims nothing.
      const second = pools.claimLegacyKeysForGoogleSub(first.claimed, UID_B, 'owner-pairing-test');
      assert.equal(second.claimedCount, 0);
      assert.ok(second.claimed.every((k) => (k as { googleSub?: string | null }).googleSub === UID_A));
    });
  } finally {
    pools.setUserKeyPoolsCloudHandleForTests(null);
    keyState.resetKeyStateCacheForTests();
    if (keyStateBackup) {
      await fs.writeFile(KEY_STATE_FILE, keyStateBackup).catch(() => undefined);
    } else {
      await fs.unlink(KEY_STATE_FILE).catch(() => undefined);
    }
  }

  if (failures.length > 0) {
    console.error(`\ntest-user-key-pools-isolation: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-user-key-pools-isolation: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
