// Slice-05 key-pool fixes — regression checks (audit 2026-12-09).
//
// H1 is covered by test-file-read-guard.ts (key-pool-enc-key denied).
// This file covers the fixes that had NO test before:
//   M1: scrub-on-load rewrite inside reserveDailyUse must not deadlock
//       (doLoadEntries wrote via saveEntries(), which waits on the
//       saveQueue task the load itself runs inside — reserve-first
//       access on a poisoned file hung forever).
//   M2: pruneKeyStates must never resurrect a 401-disabled key.
//   M3: concurrent pool writers must not silently lose each other's
//       keys (Firestore transaction, not read-then-set).
//   L1: recordKeyFailure must not overwrite a manually disabled key's
//       diagnostic fields.
//   L2: reserveDailyUse must bump the per-key usesToday for shared-
//       budget providers (and refund must undo it).
//   L4: concurrent first callers must share one file-key generation.
//
// Every check is a NEGATIVE CONTROL: it FAILS on the pre-fix behaviour
// and passes only with the fix.
//
// Run: npx tsx server/agent/__tests__/test-slice05-key-pools.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services: all state lives in a temp cwd's data/ dir (chdir
// BEFORE importing — the agent modules resolve data paths at load),
// keys are fake values, Firestore is a fake with optimistic-
// concurrency transactions.
import assert from 'node:assert';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

// Test-only encryption key (64 hex chars) — not a real secret.
process.env.KEY_POOL_ENCRYPTION_KEY = 'aa'.repeat(32);
process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-slice05';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const WORKTREE_ROOT = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-slice05-'));
process.chdir(TMP_DIR);
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });

const execFileAsync = promisify(execFile);

const keyState = await import('../keyState.ts');
const {
  setUserKeyPoolsCloudHandleForTests,
  addKeysToPool,
  deletePoolKey,
  listMaskedPool,
  readPool,
  encryptSecretString,
  decryptSecretString,
  setFirestoreReadTimeoutMsForTests,
  setFirestoreTransactionTimeoutMsForTests,
  isKeyPoolDocInvalid,
} = await import('../userKeyPools.ts');

// Generous Firestore bound: this box is heavily loaded and the fake
// is in-memory, so no real wait is expected — the bound only guards
// against a hung call, it never drives the assertions.
setFirestoreReadTimeoutMsForTests(60000);

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Race a promise against a deadline whose timer is CLEARED when the
// promise settles. The old `sleep(ms).then(throw)` races left the
// losing timer live, so the process could not exit until it fired —
// the R2-L3 300 s race hung this file for the full runner timeout
// after all 13 checks had passed.
async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { reject(new Error(message)); }, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function fingerprintFor(key: string): string {
  return crypto.createHash('sha256').update(key.trim()).digest('hex');
}

function keyStateEntry(overrides: Record<string, unknown>): Record<string, unknown> {
  const now = Date.now();
  return {
    provider: 'groq',
    status: 'live',
    cooldownUntil: 0,
    limitKind: null,
    lastError: null,
    lastSuccessAt: 0,
    lastUsedAt: now,
    totalRequests: 0,
    usesToday: 0,
    dayBucket: '',
    consecutiveFailures: 0,
    disabledReason: null,
    firstSeenAt: now,
    ...overrides,
  };
}

async function writeKeyStateFile(entries: Record<string, Record<string, unknown>>): Promise<void> {
  await fs.writeFile(
    path.join(TMP_DIR, 'data', 'key-state.json'),
    JSON.stringify({ version: 1, entries }),
    'utf-8',
  );
  keyState.resetKeyStateCacheForTests();
}

// Shared fake Firestore for the round-2 sections (R2-M1/M2/L1): a plain
// in-memory store with runTransaction. Single-writer — the transaction
// function runs against the live store with no contention simulation
// (the M3 check above owns the optimistic-concurrency fake).
type AnyRecord = Record<string, unknown>;
class R2FakeSnapshot {
  constructor(private readonly dataObj: AnyRecord | null) {}
  get exists(): boolean { return this.dataObj !== null; }
  data(): AnyRecord | null { return this.dataObj ? JSON.parse(JSON.stringify(this.dataObj)) : null; }
}
class R2FakeDocRef {
  constructor(private readonly db: R2FakeFirestore, readonly path: string) {}
  collection(name: string): R2FakeCollectionRef { return new R2FakeCollectionRef(this.db, `${this.path}/${name}`); }
  async get(): Promise<R2FakeSnapshot> {
    const rec = this.db.store.get(this.path);
    return new R2FakeSnapshot(rec ?? null);
  }
  async set(data: AnyRecord, _options?: { merge?: boolean }): Promise<void> {
    this.db.store.set(this.path, JSON.parse(JSON.stringify(data)));
  }
}
class R2FakeCollectionRef {
  constructor(private readonly db: R2FakeFirestore, private readonly path: string) {}
  doc(id: string): R2FakeDocRef { return new R2FakeDocRef(this.db, `${this.path}/${id}`); }
}
class R2FakeTx {
  constructor(private readonly db: R2FakeFirestore) {}
  async get(ref: R2FakeDocRef): Promise<R2FakeSnapshot> { return ref.get(); }
  async set(ref: R2FakeDocRef, data: AnyRecord, _options?: { merge?: boolean }): Promise<void> { return ref.set(data, _options); }
}
class R2FakeFirestore {
  readonly store = new Map<string, AnyRecord>();
  collection(name: string): R2FakeCollectionRef { return new R2FakeCollectionRef(this, name); }
  async runTransaction<T>(fn: (tx: R2FakeTx) => Promise<T>): Promise<T> {
    return fn(new R2FakeTx(this));
  }
}
/** R2-M2: the same fake, but runTransaction takes `delayMs` — the
 * SDK's contention-retry latency in miniature. */
class R2SlowFakeFirestore extends R2FakeFirestore {
  constructor(private readonly delayMs: number) { super(); }
  async runTransaction<T>(fn: (tx: R2FakeTx) => Promise<T>): Promise<T> {
    await sleep(this.delayMs);
    return super.runTransaction(fn);
  }
}

const FAKE_GROQ_POISON = `gsk_${'M'.repeat(52)}`;
const FAKE_GROQ_L2 = `gsk_${'N'.repeat(52)}`;
const FAKE_GROQ_L1 = `gsk_${'O'.repeat(52)}`;
const FAKE_GROQ_DISABLED = `gsk_${'P'.repeat(52)}`;
const FAKE_GROQ_OLD = `gsk_${'Q'.repeat(52)}`;

try {
  // ---------------------------------------------------------------- M1
  // The poisoned file MUST be the first thing keyState ever loads: no
  // keyState call may run before this check, or the lazy load caches
  // the (clean) in-memory map and the reserve-first path is never hit.
  console.log('M1 — reserve-first scrub-on-load must not deadlock:');
  await check('reserveDailyUse as the first call on a poisoned file resolves (no circular wait)', async () => {
    const now = Date.now();
    await writeKeyStateFile({
      [`groq:${fingerprintFor(FAKE_GROQ_POISON)}`]: keyStateEntry({
        fingerprint: fingerprintFor(FAKE_GROQ_POISON),
        status: 'cooldown',
        cooldownUntil: now + 60_000,
        lastError: `Groq 500 invalid key ${FAKE_GROQ_POISON}`,
        consecutiveFailures: 1,
      }),
    });
    const reserved = await withTimeout(
      keyState.reserveDailyUse('groq', FAKE_GROQ_POISON),
      30000,
      'reserveDailyUse never settled — M1 deadlock',
    );
    assert.strictEqual(reserved, true, 'the reserve must succeed once the load completes');
    const onDisk = await fs.readFile(path.join(TMP_DIR, 'data', 'key-state.json'), 'utf-8');
    assert.ok(!onDisk.includes(FAKE_GROQ_POISON), 'the scrubbed rewrite must have removed the echoed key from disk');
    const st = await keyState.getKeyState('groq', FAKE_GROQ_POISON);
    assert.ok(st && !(st.lastError || '').includes(FAKE_GROQ_POISON), 'the in-memory entry must be scrubbed too');
  });

  // ---------------------------------------------------------------- L2
  console.log('L2 — per-key usesToday moves on the reserve path:');
  await check('reserve bumps per-key usesToday for a shared-budget provider; success does not double-count; refund undoes it', async () => {
    keyState.setProviderDayCountForTests('groq', 0);
    assert.strictEqual(await keyState.reserveDailyUse('groq', FAKE_GROQ_L2), true);
    let st = await keyState.getKeyState('groq', FAKE_GROQ_L2);
    assert.ok(st, 'the reserved key must have an entry');
    assert.strictEqual(st.usesToday, 1, 'reserve must bump the per-key counter, not just the provider counter');
    await keyState.recordKeySuccess('groq', FAKE_GROQ_L2, { alreadyReserved: true });
    st = await keyState.getKeyState('groq', FAKE_GROQ_L2);
    assert.ok(st);
    assert.strictEqual(st.usesToday, 1, 'alreadyReserved success must not bump the per-key counter again');
    assert.strictEqual(await keyState.providerUsesToday('groq'), 1, 'the provider counter must still count the use exactly once');
    await keyState.refundDailyUse('groq', FAKE_GROQ_L2);
    st = await keyState.getKeyState('groq', FAKE_GROQ_L2);
    assert.ok(st);
    assert.strictEqual(st.usesToday, 0, 'a refund must undo the per-key bump');
    assert.strictEqual(await keyState.providerUsesToday('groq'), 0, 'a refund must undo the provider bump');
  });

  // ---------------------------------------------------------------- L1
  console.log('L1 — a manually disabled key keeps its diagnostics:');
  await check('a 429-RPD failure on a manually disabled key leaves its reason / lastError / limitKind alone', async () => {
    const reason = 'manually disabled in slice-05 test';
    const disabled = await keyState.disableKey('groq', FAKE_GROQ_L1, reason);
    assert.strictEqual(disabled.status, 'disabled');
    assert.strictEqual(disabled.disabledReason, reason);
    const after = await keyState.recordKeyFailure('groq', FAKE_GROQ_L1, { status: 429, kind: 'rpd' });
    assert.strictEqual(after.status, 'disabled', 'the failure must not re-enable the key');
    assert.strictEqual(after.disabledReason, reason, 'the manual reason must survive the failure');
    assert.strictEqual(after.lastError, null, 'the failure must not relabel the key as daily-limited');
    assert.strictEqual(after.limitKind, null, 'the failure must not stamp limitKind rpd on the key');
  });

  // ---------------------------------------------------------------- M2
  console.log('M2 — prune never resurrects a disabled key:');
  await check('a 40-day-idle disabled entry survives pruneKeyStates while a same-age live entry is dropped', async () => {
    const old = Date.now() - 40 * 24 * 3600 * 1000;
    await writeKeyStateFile({
      [`groq:${fingerprintFor(FAKE_GROQ_DISABLED)}`]: keyStateEntry({
        fingerprint: fingerprintFor(FAKE_GROQ_DISABLED),
        status: 'disabled',
        disabledReason: 'invalid key (401)',
        lastUsedAt: old,
        firstSeenAt: old,
      }),
      [`groq:${fingerprintFor(FAKE_GROQ_OLD)}`]: keyStateEntry({
        fingerprint: fingerprintFor(FAKE_GROQ_OLD),
        status: 'live',
        lastUsedAt: old,
        firstSeenAt: old,
      }),
    });
    const dropped = await keyState.pruneKeyStates();
    assert.strictEqual(dropped, 1, 'exactly the live entry must be pruned');
    const kept = await keyState.getKeyState('groq', FAKE_GROQ_DISABLED);
    assert.ok(kept, 'the disabled entry must still be recorded');
    assert.strictEqual(kept.status, 'disabled', 'the disabled entry must stay disabled, never revive as live');
    assert.strictEqual(await keyState.getKeyState('groq', FAKE_GROQ_OLD), null, 'the live entry must be gone');
  });

  // ---------------------------------------------------------------- M3
  console.log('M3 — concurrent pool writers must not lose keys:');
  await check('two concurrent addKeysToPool calls both land under an optimistic-concurrency transaction fake', async () => {
    // Fake Firestore with real transaction semantics: tx.get records
    // the doc version, tx.set stages, commit aborts (ABORTED) when a
    // version moved under the transaction, and runTransaction retries
    // the function — the way the Admin SDK behaves on contention. A
    // read-then-set implementation loses one writer's keys here (the
    // second wholesale write overwrites the first); the transaction
    // path retries the loser against the fresh doc instead.
    type AnyRecord = Record<string, unknown>;
    interface Stored { data: AnyRecord; version: number; }
    class Snapshot {
      constructor(private readonly dataObj: AnyRecord | null) {}
      get exists(): boolean { return this.dataObj !== null; }
      data(): AnyRecord | null { return this.dataObj ? JSON.parse(JSON.stringify(this.dataObj)) : null; }
    }
    class DocRef {
      constructor(private readonly db: VersionedFirestore, readonly path: string) {}
      collection(name: string): CollectionRef { return new CollectionRef(this.db, `${this.path}/${name}`); }
      async get(): Promise<Snapshot> {
        const rec = this.db.store.get(this.path);
        return new Snapshot(rec ? rec.data : null);
      }
    }
    class CollectionRef {
      constructor(private readonly db: VersionedFirestore, private readonly path: string) {}
      doc(id: string): DocRef { return new DocRef(this.db, `${this.path}/${id}`); }
    }
    class Tx {
      private reads = new Map<string, number>();
      private writes = new Map<string, AnyRecord>();
      constructor(private readonly db: VersionedFirestore) {}
      async get(ref: DocRef): Promise<Snapshot> {
        const rec = this.db.store.get(ref.path);
        this.reads.set(ref.path, rec ? rec.version : -1);
        return new Snapshot(rec ? rec.data : null);
      }
      async set(ref: DocRef, data: AnyRecord, _options?: { merge?: boolean }): Promise<void> {
        this.writes.set(ref.path, JSON.parse(JSON.stringify(data)));
      }
      commit(): void {
        for (const [p, v] of this.reads) {
          if (!this.writes.has(p)) continue;
          const cur = this.db.store.get(p);
          if ((cur ? cur.version : -1) !== v) {
            const e = new Error('transaction aborted: document changed') as Error & { code?: string };
            e.code = 'ABORTED';
            throw e;
          }
        }
        for (const [p, data] of this.writes) {
          const cur = this.db.store.get(p);
          this.db.store.set(p, { data, version: (cur?.version ?? 0) + 1 });
        }
      }
    }
    class VersionedFirestore {
      readonly store = new Map<string, Stored>();
      collection(name: string): CollectionRef { return new CollectionRef(this, name); }
      async runTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
        let lastErr: unknown;
        for (let attempt = 0; attempt < 5; attempt++) {
          const tx = new Tx(this);
          try {
            const out = await fn(tx);
            tx.commit();
            return out;
          } catch (e) {
            if ((e as { code?: unknown })?.code === 'ABORTED') { lastErr = e; continue; }
            throw e;
          }
        }
        throw lastErr;
      }
    }
    const UID = 'firebase-uid-test-00000000000000000001';
    const fakeDb = new VersionedFirestore();
    setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID } as never);
    const keyA = `gsk_${'A'.repeat(48)}`;
    const keyB = `gsk_${'B'.repeat(48)}`;
    const [r1, r2] = await Promise.all([
      addKeysToPool(UID, 'groq', [{ key: keyA, name: 'm3-a' }]),
      addKeysToPool(UID, 'groq', [{ key: keyB, name: 'm3-b' }]),
    ]);
    assert.strictEqual(r1.added.length, 1, 'first writer must land its key');
    assert.strictEqual(r2.added.length, 1, 'second writer must land its key (not lose to the first)');
    const listed = await listMaskedPool(UID, 'groq');
    assert.strictEqual(listed.length, 2, 'both keys must be in the pool — neither writer may drop the other');
    setUserKeyPoolsCloudHandleForTests(null);
  });

  // ---------------------------------------------------------------- L4
  console.log('L4 — concurrent first callers share one file key:');
  await check('two concurrent encryptSecretString calls decrypt under the same generated file key', async () => {
    const savedEnvKey = process.env.KEY_POOL_ENCRYPTION_KEY;
    const savedToken = process.env.SERVER_AUTH_TOKEN;
    delete process.env.KEY_POOL_ENCRYPTION_KEY;
    delete process.env.SERVER_AUTH_TOKEN;
    try {
      // No env key, no derived key: both calls must go through the
      // machine-local file key, generated on first use.
      await fs.rm(path.join(TMP_DIR, 'data', 'key-pool-enc-key'), { force: true });
      const [c1, c2] = await Promise.all([
        encryptSecretString('slice05-l4-first'),
        encryptSecretString('slice05-l4-second'),
      ]);
      assert.strictEqual(await decryptSecretString(c1), 'slice05-l4-first', 'first ciphertext must decrypt');
      assert.strictEqual(await decryptSecretString(c2), 'slice05-l4-second', 'second ciphertext must decrypt under the same file key');
    } finally {
      if (savedEnvKey !== undefined) process.env.KEY_POOL_ENCRYPTION_KEY = savedEnvKey;
      else delete process.env.KEY_POOL_ENCRYPTION_KEY;
      if (savedToken !== undefined) process.env.SERVER_AUTH_TOKEN = savedToken;
      else delete process.env.SERVER_AUTH_TOKEN;
    }
  });

  // ------------------------------------------------------- R2-M1
  console.log('R2-M1 — a present-but-invalid pool doc must never be overwritten as empty:');
  await check('addKeysToPool on a doc with one malformed entry throws KEY_POOL_DOC_INVALID and leaves the stored doc untouched', async () => {
    const UID = 'firebase-uid-test-00000000000000000005';
    const fakeDb = new R2FakeFirestore();
    setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID } as never);
    try {
      const seeded = await addKeysToPool(UID, 'groq', [{ key: `gsk_${'C'.repeat(48)}`, name: 'r2m1-a' }]);
      assert.strictEqual(seeded.added.length, 1);
      const docPath = `nexus_users/${UID}/keyPools/groq`;
      // One malformed entry (no hint, no addedAtMs — e.g. a console
      // edit) poisons the whole doc under isPoolDoc: the old code read
      // it as "empty" and the next add overwrote every stored key.
      const stored = fakeDb.store.get(docPath) as AnyRecord;
      (stored.keys as AnyRecord[]).push({
        id: 'key-0000000000000000',
        name: 'bad entry',
        encrypted: { iv: 'a', tag: 'b', data: 'c' },
      });
      const tampered = JSON.parse(JSON.stringify(fakeDb.store.get(docPath)));
      await assert.rejects(
        addKeysToPool(UID, 'groq', [{ key: `gsk_${'D'.repeat(48)}`, name: 'r2m1-b' }]),
        (err: unknown) => isKeyPoolDocInvalid(err),
        'the add must refuse with the coded invalid-doc error, not overwrite',
      );
      assert.deepEqual(fakeDb.store.get(docPath), tampered, 'the refused add must not touch the stored doc');
      // Read path throws coded invalid (pass1 A02) — never silent empty.
      await assert.rejects(readPool(UID, 'groq'), (err: unknown) => isKeyPoolDocInvalid(err));
      // A delete against the same doc refuses too (the route turns
      // the throw into 'not-found') instead of silently dropping it.
      await assert.rejects(
        deletePoolKey(UID, 'groq', 'key-0000000000000000'),
        (err: unknown) => isKeyPoolDocInvalid(err),
      );
      assert.deepEqual(fakeDb.store.get(docPath), tampered, 'the refused delete must not touch the stored doc either');
    } finally {
      setUserKeyPoolsCloudHandleForTests(null);
    }
  });

  await check('addKeysToPool on a wrong-owner doc throws KEY_POOL_DOC_INVALID and does not re-own it', async () => {
    const UID = 'firebase-uid-test-00000000000000000005';
    const fakeDb = new R2FakeFirestore();
    setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID } as never);
    try {
      const docPath = `nexus_users/${UID}/keyPools/groq`;
      fakeDb.store.set(docPath, {
        ownerUid: 'someone-else-uid',
        provider: 'groq',
        schemaVersion: 1,
        updatedAtMs: Date.now(),
        keys: [],
      });
      const before = JSON.parse(JSON.stringify(fakeDb.store.get(docPath)));
      await assert.rejects(
        addKeysToPool(UID, 'groq', [{ key: `gsk_${'E'.repeat(48)}`, name: 'r2m1-c' }]),
        (err: unknown) => isKeyPoolDocInvalid(err),
        'a wrong-owner doc must be refused, never re-owned by the caller',
      );
      assert.deepEqual(fakeDb.store.get(docPath), before, 'the wrong-owner doc must be byte-identical after the refusal');
    } finally {
      setUserKeyPoolsCloudHandleForTests(null);
    }
  });

  // ------------------------------------------------------- R2-M2
  console.log('R2-M2 — a slow (contended) transaction must not be cut off by the single-read timeout:');
  await check('a 300 ms transaction succeeds with a 50 ms read timeout (transaction bound is 10 s, not 2500 ms)', async () => {
    // Under the old code the whole transaction inherited the read
    // bound, so this fails with a 50 ms read-timeout override; with
    // the fix the transaction has its own 10 s bound and commits.
    const UID = 'firebase-uid-test-00000000000000000005';
    const fakeDb = new R2SlowFakeFirestore(300);
    setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID } as never);
    setFirestoreReadTimeoutMsForTests(50);
    setFirestoreTransactionTimeoutMsForTests(5000);
    try {
      const added = await addKeysToPool(UID, 'groq', [{ key: `gsk_${'F'.repeat(48)}`, name: 'r2m2-a' }]);
      assert.strictEqual(added.added.length, 1, 'the slow transaction must commit, not time out');
    } finally {
      setFirestoreReadTimeoutMsForTests(60000);
      setFirestoreTransactionTimeoutMsForTests(null);
      setUserKeyPoolsCloudHandleForTests(null);
    }
  });

  await check('the transaction bound still bites: a 300 ms transaction with a 50 ms transaction timeout rejects', async () => {
    const UID = 'firebase-uid-test-00000000000000000005';
    const fakeDb = new R2SlowFakeFirestore(300);
    setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID } as never);
    setFirestoreReadTimeoutMsForTests(50);
    setFirestoreTransactionTimeoutMsForTests(50);
    try {
      await assert.rejects(
        addKeysToPool(UID, 'groq', [{ key: `gsk_${'G'.repeat(48)}`, name: 'r2m2-b' }]),
        (err: unknown) => err instanceof Error && /timeout/i.test(err.message),
        'the transaction must still fail bounded instead of hanging',
      );
    } finally {
      setFirestoreReadTimeoutMsForTests(60000);
      setFirestoreTransactionTimeoutMsForTests(null);
      setUserKeyPoolsCloudHandleForTests(null);
    }
  });

  // ------------------------------------------------------- R2-L1
  // Driven through routeChatCompletion with a stubbed global fetch
  // (same pattern as test-provider-failure-isolation.ts): the router
  // is the only caller of the reserve/refund pairing, and the flag
  // lives inside its key loop.
  console.log('R2-L1 — the router reserve/refund pairing is single-shot:');
  const { routeChatCompletion } = await import('../../router/index.ts');
  const { seedConfiguredProviderModels } = await import('../modelChain.ts');
  const GROQ_MODEL = 'openai/gpt-oss-20b';
  const L1_UID = 'firebase-uid-test-00000000000000000005';

  await check('a delivered-but-oversize reply keeps its counted use and does not park the key (no refund after success)', async () => {
    const fakeDb = new R2FakeFirestore();
    setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: L1_UID } as never);
    const KEY_A = `gsk_${'R'.repeat(48)}`;
    try {
      const seeded = await addKeysToPool(L1_UID, 'groq', [{ key: KEY_A, name: 'r2l1-a' }]);
      assert.strictEqual(seeded.added.length, 1);
      assert.ok((await seedConfiguredProviderModels()) > 0, 'the groq model must be seeded for the turn');
      // The turn may attempt several groq models from the chain (each
      // a fetch + a reserve), so the assertions are relational:
      // every attempted send stays counted exactly once. Old code
      // refunded each attempt and parked the key after the first.
      let fetchCalls = 0;
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response('x'.repeat(1024 * 1024 + 64), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;
      try {
        await assert.rejects(
          routeChatCompletion({ model: GROQ_MODEL, messages: [{ role: 'user', content: 'hi' }], ownerKey: 'legacy', googleSub: L1_UID }),
          (err: unknown) => err instanceof Error && /size cap/.test(err.message),
        );
      } finally {
        globalThis.fetch = origFetch;
      }
      assert.ok(fetchCalls >= 1, 'the stubbed provider must have been called');
      const st = await keyState.getKeyState('groq', KEY_A, L1_UID);
      assert.ok(st, 'the serving key must have a state entry');
      assert.strictEqual(st.usesToday, fetchCalls, 'every delivered send stays counted — no refund after a recorded success');
      assert.strictEqual(st.status, 'live', 'the key that just succeeded must not be parked as a failure');
      assert.strictEqual(await keyState.providerUsesToday('groq', L1_UID), fetchCalls, 'the provider counter must count each delivered use exactly once');
    } finally {
      setUserKeyPoolsCloudHandleForTests(null);
    }
  });

  await check('an abort landing after a failed-response refund refunds exactly once (counter returns to its prior level)', async () => {
    const fakeDb = new R2FakeFirestore();
    setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: L1_UID } as never);
    const KEY_B = `gsk_${'S'.repeat(48)}`;
    try {
      const seeded = await addKeysToPool(L1_UID, 'groq', [{ key: KEY_B, name: 'r2l1-b' }]);
      assert.strictEqual(seeded.added.length, 1);
      await seedConfiguredProviderModels();
      // The provider counter already holds L1-a's delivered uses: the
      // aborted turn must reserve (+1) and refund exactly once (-1).
      // NOTE: the double refund's second call is a no-op on the bare
      // counters (floor 0) unless another turn reserves in between,
      // so this check pins the refund-still-happens half — a broken
      // single-shot flag that never refunded would leave the counter
      // one high here.
      const countBefore = await keyState.providerUsesToday('groq', L1_UID);
      assert.ok(countBefore >= 1, 'L1-a must have left at least one counted use');
      const controller = new AbortController();
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => {
        // Abort as the body starts streaming — after the fetch
        // "succeeded", before the router's refund: the non-ok branch
        // refunds, throwIfCallerAborted throws, and the catch's abort
        // branch must NOT refund the same reservation again.
        const stream = new ReadableStream({
          start(c) {
            controller.abort();
            c.enqueue(new TextEncoder().encode('upstream 500'));
            c.close();
          },
        });
        return new Response(stream, { status: 500, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch;
      try {
        await assert.rejects(
          routeChatCompletion({ model: GROQ_MODEL, messages: [{ role: 'user', content: 'hi' }], ownerKey: 'legacy', googleSub: L1_UID, signal: controller.signal }),
          (err: unknown) => err instanceof Error && err.name === 'AbortError',
        );
      } finally {
        globalThis.fetch = origFetch;
      }
      const st = await keyState.getKeyState('groq', KEY_B, L1_UID);
      assert.ok(st, 'the aborted key must have a state entry');
      assert.strictEqual(st.usesToday, 0, 'the aborted attempt must be refunded exactly once');
      assert.strictEqual(await keyState.providerUsesToday('groq', L1_UID), countBefore, 'only L1-a\'s delivered uses must remain counted');
    } finally {
      setUserKeyPoolsCloudHandleForTests(null);
    }
  });

  // ------------------------------------------------------- R2-L3
  console.log('R2-L3 — two processes racing the first file-key generation must share one key:');
  await check('two concurrent child processes encrypting under a fresh file key both decrypt', async () => {
    const savedEnvKey = process.env.KEY_POOL_ENCRYPTION_KEY;
    const savedToken = process.env.SERVER_AUTH_TOKEN;
    delete process.env.KEY_POOL_ENCRYPTION_KEY;
    delete process.env.SERVER_AUTH_TOKEN;
    try {
      // The children import the module FIRST, then wait at a start
      // gate and encrypt together, so both see "no key file" and
      // generate. On the old plain-write code the last writer won with
      // a different key and the first child's ciphertext never
      // decrypted; the 'wx' write makes the loser re-read the winner's
      // key instead. Two rounds: the race window is milliseconds, so
      // a single round can serialize by luck and pass on old code.
      const childSrc = [
        "import fs from 'node:fs/promises';",
        "import path from 'node:path';",
        'const dir = process.argv[2];',
        'const modulePath = process.argv[3];',
        'const tag = process.argv[4];',
        'const round = process.argv[5];',
        'const { encryptSecretString } = await import(modulePath);',
        "await fs.writeFile(path.join(dir, `l3-ready-${round}-${tag}`), 'x');",
        'for (let i = 0; i < 90000; i++) {',
        "  try { await fs.access(path.join(dir, `l3-go-${round}`)); break; } catch { await new Promise((r) => setTimeout(r, 2)); }",
        '}',
        "const c = await encryptSecretString(`slice05-l3-${round}-${tag}`);",
        "await fs.writeFile(path.join(dir, `l3-cipher-${round}-${tag}.txt`), c, 'utf-8');",
        '',
      ].join('\n');
      const childPath = path.join(TMP_DIR, 'l3-child.mts');
      await fs.writeFile(childPath, childSrc, 'utf-8');
      const tsxBin = path.join(WORKTREE_ROOT, 'node_modules', '.bin', 'tsx');
      const modulePath = path.join(WORKTREE_ROOT, 'server', 'agent', 'userKeyPools.ts');
      const childEnv = { ...process.env, KEY_POOL_ENCRYPTION_KEY: '', SERVER_AUTH_TOKEN: '' };
      for (const round of ['1', '2']) {
        await fs.rm(path.join(TMP_DIR, 'data', 'key-pool-enc-key'), { force: true });
        const runChild = (tag: string): Promise<{ stdout: string; stderr: string }> =>
          execFileAsync(tsxBin, [childPath, TMP_DIR, modulePath, tag, round], { cwd: TMP_DIR, env: childEnv });
        const pA = runChild('a');
        const pB = runChild('b');
        for (let i = 0; i < 1200; i++) {
          try {
            await fs.access(path.join(TMP_DIR, `l3-ready-${round}-a`));
            await fs.access(path.join(TMP_DIR, `l3-ready-${round}-b`));
            break;
          } catch {
            await sleep(5);
          }
        }
        await fs.writeFile(path.join(TMP_DIR, `l3-go-${round}`), 'x');
        // Generous exit bound: under the loaded box a tsx child can
        // take minutes just to import the module graph (the parent
        // run itself took ~20 min); 60 s was a timeout, not a failure.
        await withTimeout(
          Promise.all([pA, pB]),
          300000,
          `L3 child processes did not exit (round ${round})`,
        );
        const cA = await fs.readFile(path.join(TMP_DIR, `l3-cipher-${round}-a.txt`), 'utf-8');
        const cB = await fs.readFile(path.join(TMP_DIR, `l3-cipher-${round}-b.txt`), 'utf-8');
        assert.strictEqual(await decryptSecretString(cA), `slice05-l3-${round}-a`, `round ${round}: first child ciphertext must decrypt`);
        assert.strictEqual(await decryptSecretString(cB), `slice05-l3-${round}-b`, `round ${round}: second child ciphertext must decrypt under the same file key`);
      }
    } finally {
      if (savedEnvKey !== undefined) process.env.KEY_POOL_ENCRYPTION_KEY = savedEnvKey;
      else delete process.env.KEY_POOL_ENCRYPTION_KEY;
      if (savedToken !== undefined) process.env.SERVER_AUTH_TOKEN = savedToken;
      else delete process.env.SERVER_AUTH_TOKEN;
    }
  });

  // ------------------------------------------------- R2-P2 (pass 2)
  console.log('R2-P2-S05 — pass-2 fixes:');
  const { scrubKeyMaterial } = await import('../keyScrub.ts');
  const { isSecretBasename, isArchiveExcludedBasename } = await import('../secretDenyList.ts');

  await check('L4: scrubber covers xai-/csk- shapes and bare api_key echoes', () => {
    const xai = `xai-${'X'.repeat(40)}`;
    const csk = `csk-${'Y'.repeat(40)}`;
    const generic = `customkey-${'Z'.repeat(24)}`;
    const scrubbed = scrubKeyMaterial(`err ${xai} ${csk} api_key=${generic} x-goog-api-key: ${generic}`);
    assert.ok(!scrubbed.includes(xai), 'xai- key must be scrubbed');
    assert.ok(!scrubbed.includes(csk), 'csk- key must be scrubbed');
    assert.ok(!scrubbed.includes(generic), 'bare api_key echo must be scrubbed');
  });

  await check('L8: deny-list is case-insensitive and covers standard private-key names', () => {
    for (const name of ['.ENV', 'Router-Keys.json', 'KEY-STATE.JSON.corrupt-1', 'CERT.PEM',
      'id_ecdsa', 'id_dsa', 'id_ed25519_sk', 'cert.p12', 'cert.PFX', 'app.keystore', 'app.jks',
      'credentials.json', '.git-credentials', 'service-account-prod.json',
      'proj-firebase-adminsdk-abc123.json']) {
      assert.strictEqual(isSecretBasename(name), true, `${name} must be denied`);
    }
    assert.strictEqual(isArchiveExcludedBasename('FIREBASE.TS'), true);
    assert.strictEqual(isSecretBasename('index.ts'), false);
    assert.strictEqual(isSecretBasename('service-account-notes.txt'), false);
  });

  await check('L7: stale shared day-counter rows are pruned on load/prune', async () => {
    const today = keyState.pacificDayString();
    await fs.writeFile(path.join(TMP_DIR, 'data', 'key-state.json'), JSON.stringify({
      version: 1,
      entries: {},
      providerDayCounts: {
        'groq:2000-01-01': { day: '2000-01-01', count: 7 },
        [`groq:${today}`]: { day: today, count: 3 },
      },
    }), 'utf-8');
    keyState.resetKeyStateCacheForTests();
    assert.strictEqual(await keyState.providerUsesToday('groq'), 3, 'current-day row survives');
    const onDisk = JSON.parse(await fs.readFile(path.join(TMP_DIR, 'data', 'key-state.json'), 'utf-8')) as AnyRecord;
    const counts = onDisk.providerDayCounts as AnyRecord;
    assert.ok(!('groq:2000-01-01' in counts), 'stale row must be dropped from disk on load');
    assert.ok(`groq:${today}` in counts, 'current row stays');
  });

  await check('L5: pool-doc validation binds provider and bounds entry fields', async () => {
    const UID = 'firebase-uid-test-00000000000000000007';
    const fakeDb = new R2FakeFirestore();
    setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID } as never);
    try {
      const seeded = await addKeysToPool(UID, 'groq', [{ key: `gsk_${'F'.repeat(48)}`, name: 'l5-a' }]);
      assert.strictEqual(seeded.added.length, 1);
      const docPath = `nexus_users/${UID}/keyPools/groq`;
      const valid = JSON.parse(JSON.stringify(fakeDb.store.get(docPath))) as AnyRecord;
      const variants: Array<[string, (doc: AnyRecord) => void]> = [
        ['wrong provider', (doc) => { doc.provider = 'gemini'; }],
        ['hint carries the key', (doc) => { (doc.keys as AnyRecord[])[0].hint = `gsk_${'F'.repeat(48)}`; }],
        ['duplicate ids', (doc) => { (doc.keys as AnyRecord[]).push({ ...(doc.keys as AnyRecord[])[0] }); }],
        ['over cap', (doc) => {
          const entry = (doc.keys as AnyRecord[])[0];
          doc.keys = Array.from({ length: 51 }, (_, i) => ({ ...entry, id: `key-${String(i).padStart(16, '0')}` }));
        }],
        ['non-boolean disabled', (doc) => { (doc.keys as AnyRecord[])[0].disabled = 'yes'; }],
        ['unbounded name', (doc) => { (doc.keys as AnyRecord[])[0].name = 'n'.repeat(500); }],
        ['bad label', (doc) => { (doc.keys as AnyRecord[])[0].projectId = 'bad label!'; }],
      ];
      for (const [label, mutate] of variants) {
        const doc = JSON.parse(JSON.stringify(valid)) as AnyRecord;
        mutate(doc);
        fakeDb.store.set(docPath, doc);
        await assert.rejects(readPool(UID, 'groq'), (err: unknown) => isKeyPoolDocInvalid(err), `${label}: read must refuse the doc`);
        await assert.rejects(
          addKeysToPool(UID, 'groq', [{ key: `gsk_${'G'.repeat(48)}`, name: 'l5-b' }]),
          (err: unknown) => isKeyPoolDocInvalid(err),
          `${label}: write must refuse with KEY_POOL_DOC_INVALID`,
        );
      }
      fakeDb.store.set(docPath, valid);
      assert.ok(await readPool(UID, 'groq'), 'the valid doc still reads');
    } finally {
      setUserKeyPoolsCloudHandleForTests(null);
    }
  });

  await check('L6: an unreadable-but-valid key file is never renamed away as corrupt', async () => {
    const savedEnvKey = process.env.KEY_POOL_ENCRYPTION_KEY;
    const savedToken = process.env.SERVER_AUTH_TOKEN;
    delete process.env.KEY_POOL_ENCRYPTION_KEY;
    delete process.env.SERVER_AUTH_TOKEN;
    const keyFile = path.join(TMP_DIR, 'data', 'key-pool-enc-key');
    try {
      const cipher = await encryptSecretString('l6-secret');
      assert.strictEqual(await decryptSecretString(cipher), 'l6-secret');
      await fs.chmod(keyFile, 0o000);
      if (typeof process.getuid === 'function' && process.getuid() === 0) return; // root ignores chmod
      await assert.rejects(
        encryptSecretString('l6-other'),
        'generation must refuse (propagate the read error), not replace the file',
      );
      await fs.chmod(keyFile, 0o600);
      assert.strictEqual(await decryptSecretString(cipher), 'l6-secret',
        'the original key file must still be in place and decrypting');
    } finally {
      await fs.chmod(keyFile, 0o600).catch(() => undefined);
      if (savedEnvKey !== undefined) process.env.KEY_POOL_ENCRYPTION_KEY = savedEnvKey;
      if (savedToken !== undefined) process.env.SERVER_AUTH_TOKEN = savedToken;
    }
  });

  await check('M1: oversize fails fast after ONE delivered send (S23-M2 dedupe owner supersedes the 2-model cap) — two keys x chain models burn exactly 1 counted use', async () => {
    const fakeDb = new R2FakeFirestore();
    setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: L1_UID } as never);
    try {
      await addKeysToPool(L1_UID, 'groq', [
        { key: `gsk_${'T'.repeat(48)}`, name: 'p2m1-a' },
        { key: `gsk_${'U'.repeat(48)}`, name: 'p2m1-b' },
      ]);
      await seedConfiguredProviderModels();
      let fetchCalls = 0;
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response('x'.repeat(1024 * 1024 + 64), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;
      try {
        await assert.rejects(
          routeChatCompletion({ model: GROQ_MODEL, messages: [{ role: 'user', content: 'hi' }], ownerKey: 'legacy', googleSub: L1_UID }),
          (err: unknown) => err instanceof Error && /size cap/.test(err.message),
        );
      } finally {
        globalThis.fetch = origFetch;
      }
      assert.strictEqual(fetchCalls, 1,
        `oversize must fail fast after one delivered send (413), got ${String(fetchCalls)}`);
    } finally {
      setUserKeyPoolsCloudHandleForTests(null);
    }
  });

  await check('L1: a non-serializable body refunds its reservation (no phantom use)', async () => {
    const fakeDb = new R2FakeFirestore();
    setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: L1_UID } as never);
    const KEY_C = `gsk_${'V'.repeat(48)}`;
    try {
      await addKeysToPool(L1_UID, 'groq', [{ key: KEY_C, name: 'p2l1-c' }]);
      await seedConfiguredProviderModels();
      const circular: Record<string, unknown> = { role: 'user', content: 'hi' };
      circular.self = circular;
      await assert.rejects(
        routeChatCompletion({
          model: GROQ_MODEL,
          messages: [circular] as never,
          ownerKey: 'legacy', googleSub: L1_UID,
        }),
        (err: unknown) => err instanceof Error && /not JSON-serializable/.test(err.message),
      );
      const st = await keyState.getKeyState('groq', KEY_C, L1_UID);
      assert.strictEqual(st?.usesToday ?? 0, 0, 'no request was sent — no use may stay counted');
    } finally {
      setUserKeyPoolsCloudHandleForTests(null);
    }
  });

  await check('M2+L3: per-round accounting counts delivered rounds; stats are owner-scoped', async () => {
    const orchestrator = await import('../apiOrchestrator.ts');
    const mkKey = (id: string, value: string, googleSub?: string) => ({
      id, provider: 'groq' as const, name: id, apiKey: value, model: 'm',
      isActive: true, rpmLimit: 15, ...(googleSub ? { googleSub } : {}),
    });
    // Failure after 2 delivered rounds of 3 paced: refund only 1.
    const failKey = mkKey('p2m2-fail', `gsk_${'W'.repeat(48)}`);
    assert.strictEqual(await keyState.reserveDailyUse('groq', failKey.apiKey), true);
    orchestrator.beginKeyAttemptAccounting(failKey as never);
    for (let round = 0; round < 3; round++) {
      await orchestrator.paceAndTrackKeyRound(failKey as never, round);
      if (round < 2) orchestrator.noteKeyRoundDelivered(failKey as never);
    }
    assert.strictEqual(await orchestrator.settleKeyAttemptAccounting(failKey as never, false), 2);
    let st = await keyState.getKeyState('groq', failKey.apiKey);
    assert.strictEqual(st?.usesToday, 2, 'delivered rounds stay counted, the failed round refunds');
    assert.strictEqual(st?.totalRequests, 2);
    // Success: 3 rounds count 3, not 1.
    const okKey = mkKey('p2m2-ok', `gsk_${'X'.repeat(48)}`);
    assert.strictEqual(await keyState.reserveDailyUse('groq', okKey.apiKey), true);
    orchestrator.beginKeyAttemptAccounting(okKey as never);
    for (let round = 0; round < 3; round++) {
      await orchestrator.paceAndTrackKeyRound(okKey as never, round);
      orchestrator.noteKeyRoundDelivered(okKey as never);
    }
    const delivered = await orchestrator.settleKeyAttemptAccounting(okKey as never, true);
    assert.strictEqual(delivered, 3);
    await orchestrator.recordKeySuccess(okKey.id, 'groq', okKey.apiKey, { alreadyReserved: true, count: delivered }, null);
    st = await keyState.getKeyState('groq', okKey.apiKey);
    assert.strictEqual(st?.usesToday, 3, 'a 3-round attempt counts 3 uses');
    assert.strictEqual(st?.totalRequests, 3);
    // L3: same key id/value under two owners — A's disable must not
    // drop B's key in selectBestKey.
    const sharedValue = `gsk_${'Y'.repeat(48)}`;
    await keyState.disableKey('groq', sharedValue, 'invalid key (401)', 'uid-owner-a');
    const keyA = mkKey('pool-groq-same', sharedValue, 'uid-owner-a');
    const keyB = mkKey('pool-groq-same', sharedValue, 'uid-owner-b');
    await orchestrator.rehydrateKeyStats([keyA as never, keyB as never]);
    assert.strictEqual(orchestrator.selectBestKey([keyA as never], 'groq').key, null,
      'owner A disabled key stays unselectable');
    assert.strictEqual(orchestrator.selectBestKey([keyB as never], 'groq').key?.id, 'pool-groq-same',
      'owner B copy of the same value stays selectable');
  });

  await check('M4: descriptors carry owner namespaces; TTS reserves/refunds in the key namespace', async () => {
    const { listProviderKeyDescriptors } = await import('../modelChain.ts');
    const UID = 'firebase-uid-test-00000000000000000008';
    const fakeDb = new R2FakeFirestore();
    setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID } as never);
    const savedGroqEnv = process.env.GROQ_API_KEYS;
    const envKey = `gsk_${'Z'.repeat(48)}`;
    const poolKey = `gsk_${'1'.repeat(48)}`;
    process.env.GROQ_API_KEYS = envKey;
    try {
      await addKeysToPool(UID, 'groq', [{ key: poolKey, name: 'p2m4-pool' }]);
      const descriptors = await listProviderKeyDescriptors('groq', 'legacy', { googleSub: UID });
      const envDesc = descriptors.find((d) => d.value === envKey);
      const poolDesc = descriptors.find((d) => d.value === poolKey);
      assert.strictEqual(envDesc, undefined, 'env key hidden from legacy/non-owner descriptors');
      assert.strictEqual(poolDesc?.ownerUid, UID, 'pool key carries its owner uid');
    } finally {
      if (savedGroqEnv !== undefined) process.env.GROQ_API_KEYS = savedGroqEnv;
      else delete process.env.GROQ_API_KEYS;
      setUserKeyPoolsCloudHandleForTests(null);
    }
    // TTS: success counts once in the caller namespace (test seam),
    // failure refunds to zero.
    const { speakText } = await import('../voiceTts.ts');
    const ttsKey = `AIza${'T'.repeat(35)}`;
    const audioBody = JSON.stringify({
      candidates: [{ content: { parts: [{ inlineData: { data: 'AAAAAAAA', mimeType: 'audio/L16;rate=24000' } }] } }],
    });
    const okFetch = (async () => new Response(audioBody, {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;
    const result = await speakText('hello', { keys: [ttsKey], googleSub: UID, fetchImpl: okFetch });
    assert.strictEqual(result.audioBase64, 'AAAAAAAA');
    let st = await keyState.getKeyState('gemini', ttsKey, UID);
    assert.strictEqual(st?.usesToday, 1, 'TTS success counts exactly one reserved use');
    const failKey = `AIza${'U'.repeat(35)}`;
    const failFetch = (async () => new Response(
      JSON.stringify({ error: { message: 'boom' } }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;
    await assert.rejects(speakText('hello', { keys: [failKey], googleSub: UID, fetchImpl: failFetch }));
    st = await keyState.getKeyState('gemini', failKey, UID);
    assert.strictEqual(st?.usesToday ?? 0, 0, 'TTS failure refunds its reservation');
  });

  await check('L2+M4 source pins: dashboard load and transcribe use owner namespaces + reserve', async () => {
    const keysSrc = await fs.readFile(path.join(WORKTREE_ROOT, 'server', 'router', 'keys.ts'), 'utf-8');
    assert.ok(keysSrc.includes('setProjectId(k.provider, k.key, k.projectId, k.googleSub ?? undefined)'),
      'doLoadKeys must push project labels in the key owner namespace');
    assert.ok(keysSrc.includes('persistedOverlay(k.provider, k.key, { cooldownUntil: 0, uses: 0, invalid: false }, k.googleSub ?? undefined)'),
      'doLoadKeys overlay must read the key owner namespace');
    const serverSrc = await fs.readFile(path.join(WORKTREE_ROOT, 'server.ts'), 'utf-8');
    const transcribe = serverSrc.slice(serverSrc.indexOf("/api/voice/transcribe"));
    assert.ok(transcribe.includes('listProviderKeyDescriptors'), 'transcribe uses descriptors');
    assert.ok(transcribe.includes('reserveDailyUse'), 'transcribe reserves before sending');
    assert.ok(transcribe.includes('isKeyUsable'), 'transcribe skips disabled/parked keys');
  });

} finally {
  setFirestoreReadTimeoutMsForTests(null);
  setFirestoreTransactionTimeoutMsForTests(null);
}

// ---------------------------------------------------------------- summary
console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
