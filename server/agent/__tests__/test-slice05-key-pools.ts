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
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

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

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-slice05-'));
process.chdir(TMP_DIR);
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });

const keyState = await import('../keyState.ts');
const {
  setUserKeyPoolsCloudHandleForTests,
  addKeysToPool,
  listMaskedPool,
  encryptSecretString,
  decryptSecretString,
  setFirestoreReadTimeoutMsForTests,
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
    const reserved = await Promise.race([
      keyState.reserveDailyUse('groq', FAKE_GROQ_POISON),
      sleep(30000).then(() => { throw new Error('reserveDailyUse never settled — M1 deadlock'); }),
    ]);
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
} finally {
  setFirestoreReadTimeoutMsForTests(null);
}

// ---------------------------------------------------------------- summary
console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
