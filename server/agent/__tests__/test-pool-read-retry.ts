// Pool-read retry tests (F1 follow-up, 2026-12-06).
//
// Run: npx tsx server/agent/__tests__/test-pool-read-retry.ts
// Exit 0 on pass, non-zero on failure.
//
// No live Firebase needed: the Firestore handle is a fake
// (setUserKeyPoolsCloudHandleForTests) whose .get() can be made to fail
// a controlled number of times, so the retry behaviour is observable
// via getCalls.
//
// Pins (spec: "3 attempts" = 3 .get() calls total, not initial + 3):
//   - readPool retries a failing .get() and returns the doc once the
//     read succeeds (2 failures, then success = 3 calls).
//   - readPool makes EXACTLY 3 attempts total, then THROWS a coded
//     error (code KEY_POOL_READ_FAILED, clean retryable message) —
//     never a silent null, never a 4th attempt.
//   - A missing doc reads as null with exactly ONE .get(); an
//     invalid-shape / wrong-owner doc is corrupt pool data and fails
//     closed (refusing to overwrite it) with one attempt, no retry.
//   - The router gate (routeChatCompletion) maps the coded failure to
//     an honest distinct-code error (KEY_POOL_READ_FAILED_MESSAGE /
//     KEY_POOL_READ_FAILED_CODE) — never NO_PROVIDER_KEYS. The control
//     case (healthy but empty pool) still yields NO_PROVIDER_KEYS, so
//     the two failures stay distinguishable.
//   - loadSecrets propagates the coded failure (rejects with
//     KEY_POOL_READ_FAILED) instead of swallowing it to "no pool keys"
//     (the apiOrchestrator.ts:1139 `.catch(() => [])` swallow). The
//     control case (healthy empty pool) still resolves with no pool
//     keys and no throw.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';

// Fake Firebase uid (test fixture only — not a real account id).
const UID = 'firebase-uid-pool-retry-0000000000000001';
// Fake Firebase uid for the wrong-owner doc (test fixture only).
const OTHER_UID = 'firebase-uid-pool-retry-0000000000000002';

// Test-only encryption key (64 hex chars) — not a real secret. Seeding
// goes through direct store literals (readPool never decrypts), but the
// pool module reads the key config at import time in some paths.
process.env.KEY_POOL_ENCRYPTION_KEY = 'aa'.repeat(32);
process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-pool-read-retry';

// Isolated cwd: .secrets.json / data/ reads land in a tmp dir, never in
// the repo (loadSecrets reads .secrets.json from cwd; the router reads
// data/router-keys.json and usage from cwd).
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-pool-read-retry-'));
process.chdir(TMP_DIR);

// No env provider keys anywhere: the gate / loadSecrets checks must see
// only the (mocked) Firestore pool, never a stray env key.
for (const name of [
  'GEMINI_API_KEYS', 'GROQ_API_KEYS', 'OPENROUTER_API_KEYS',
  'GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY',
  'FREE_LLM_API_KEY',
]) {
  delete process.env[name];
}

const {
  readPool,
  KEY_POOL_READ_FAILED_CODE,
  isKeyPoolReadFailed,
  setUserKeyPoolsCloudHandleForTests,
} = await import('../userKeyPools.ts');

const {
  NO_PROVIDER_KEYS_CODE,
  NO_PROVIDER_KEYS_MESSAGE,
  KEY_POOL_READ_FAILED_MESSAGE,
} = await import('../../router/keys.ts');

const { routeChatCompletion } = await import('../../router/index.ts');
const { loadSecrets } = await import('../apiOrchestrator.ts');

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

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

// --- In-memory fake Firestore (only the chain readPool uses) -----------
// .get() fails `failGetTimes` times (transient) before answering, so the
// retry behaviour is observable via getCalls.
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
    private readonly state: { failGetTimes: number; getCalls: number },
  ) {}

  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.store, `${this.path}/${name}`, this.state);
  }

  get(): Promise<FakeSnapshot> {
    this.state.getCalls += 1;
    if (this.state.failGetTimes > 0) {
      this.state.failGetTimes -= 1;
      return Promise.reject(new Error('fake Firestore unavailable'));
    }
    return Promise.resolve(new FakeSnapshot(this.store.get(this.path) ?? null));
  }

  set(data: AnyRecord): Promise<void> {
    this.store.set(this.path, JSON.parse(JSON.stringify(data)));
    return Promise.resolve();
  }
}

class FakeCollectionRef {
  constructor(
    private readonly store: Map<string, AnyRecord>,
    private readonly path: string,
    private readonly state: { failGetTimes: number; getCalls: number },
  ) {}

  doc(id: string): FakeDocRef {
    return new FakeDocRef(this.store, `${this.path}/${id}`, this.state);
  }
}

class FakeFirestore {
  readonly store = new Map<string, AnyRecord>();
  readonly state = { failGetTimes: 0, getCalls: 0 };

  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.store, name, this.state);
  }
}

function poolDocPath(provider: string): string {
  return `nexus_users/${UID}/keyPools/${provider}`;
}

function validPoolDoc(ownerUid: string = UID): AnyRecord {
  return { ownerUid, provider: 'gemini', schemaVersion: 1, updatedAtMs: 1700000000000, keys: [] };
}

const savedRenderUrl = process.env.RENDER_EXTERNAL_URL;
const savedNodeEnv = process.env.NODE_ENV;

async function main(): Promise<void> {
  try {
    // --- readPool retry --------------------------------------------------
    await check('readPool: transient .get() failures retry and then succeed', async () => {
      const fake = new FakeFirestore();
      fake.store.set(poolDocPath('gemini'), validPoolDoc());
      fake.state.failGetTimes = 2;
      setUserKeyPoolsCloudHandleForTests({ db: fake as unknown as Firestore, uid: UID });
      const doc = await readPool(UID, 'gemini');
      assert.ok(doc, 'must return the doc once the read succeeds');
      assert.equal(doc.ownerUid, UID);
      assert.equal(fake.state.getCalls, 3, 'two failed attempts + one success');
    });

    await check('readPool: persistent failure throws coded KEY_POOL_READ_FAILED after EXACTLY 3 attempts', async () => {
      const fake = new FakeFirestore();
      fake.store.set(poolDocPath('gemini'), validPoolDoc());
      fake.state.failGetTimes = 10;
      setUserKeyPoolsCloudHandleForTests({ db: fake as unknown as Firestore, uid: UID });
      let thrown: unknown;
      try {
        await readPool(UID, 'gemini');
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown instanceof Error, 'must throw after retries');
      assert.equal((thrown as { code?: unknown }).code, KEY_POOL_READ_FAILED_CODE);
      assert.equal((thrown as Error).message, 'Failed to read key pool — please try again.');
      assert.equal(isKeyPoolReadFailed(thrown), true);
      assert.equal(isKeyPoolReadFailed(new Error('other')), false);
      assert.equal(isKeyPoolReadFailed(null), false);
      assert.equal(fake.state.getCalls, 3, 'exactly 3 attempts total, not 4');
    });

    await check('readPool: missing doc returns null with one attempt, no throw', async () => {
      const fake = new FakeFirestore();
      setUserKeyPoolsCloudHandleForTests({ db: fake as unknown as Firestore, uid: UID });
      assert.equal(await readPool(UID, 'gemini'), null);
      assert.equal(fake.state.getCalls, 1);
    });

    await check('readPool: invalid-shape doc fails closed with one attempt', async () => {
      const fake = new FakeFirestore();
      fake.store.set(poolDocPath('gemini'), { ownerUid: UID, provider: 'gemini' });
      setUserKeyPoolsCloudHandleForTests({ db: fake as unknown as Firestore, uid: UID });
      await assert.rejects(readPool(UID, 'gemini'), /unreadable — refusing to overwrite/);
      assert.equal(fake.state.getCalls, 1, 'a corrupt doc is not a transient read failure — no retry');
    });

    await check('readPool: wrong-owner doc fails closed with one attempt', async () => {
      const fake = new FakeFirestore();
      fake.store.set(poolDocPath('gemini'), validPoolDoc(OTHER_UID));
      setUserKeyPoolsCloudHandleForTests({ db: fake as unknown as Firestore, uid: UID });
      await assert.rejects(readPool(UID, 'gemini'), /unreadable — refusing to overwrite/);
      assert.equal(fake.state.getCalls, 1, 'a tampered ownerUid is corrupt data — no retry, never overwritten');
    });

    // --- Router gate mapping ---------------------------------------------
    await check('gate: a coded pool-read failure maps to an honest distinct-code error, never NO_PROVIDER_KEYS', async () => {
      const fake = new FakeFirestore();
      fake.state.failGetTimes = 100;
      setUserKeyPoolsCloudHandleForTests({ db: fake as unknown as Firestore, uid: UID });
      let thrown: unknown;
      try {
        await routeChatCompletion({
          model: 'auto:balanced',
          messages: [{ role: 'user', content: 'hi' }],
          leaseHolder: 'test-lease-pool-retry',
          ownerKey: 'test-owner-pool-retry',
          googleSub: UID,
        });
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown instanceof Error, 'the gate must throw on a pool-read failure');
      assert.equal((thrown as { code?: unknown }).code, KEY_POOL_READ_FAILED_CODE);
      assert.notEqual((thrown as { code?: unknown }).code, NO_PROVIDER_KEYS_CODE);
      assert.equal((thrown as Error).message, KEY_POOL_READ_FAILED_MESSAGE);
      assert.notEqual((thrown as Error).message, NO_PROVIDER_KEYS_MESSAGE);
    });

    await check('gate: a healthy but empty pool still yields NO_PROVIDER_KEYS (control)', async () => {
      const fake = new FakeFirestore();
      setUserKeyPoolsCloudHandleForTests({ db: fake as unknown as Firestore, uid: UID });
      let thrown: unknown;
      try {
        await routeChatCompletion({
          model: 'auto:balanced',
          messages: [{ role: 'user', content: 'hi' }],
          leaseHolder: 'test-lease-pool-retry',
          ownerKey: 'test-owner-pool-retry',
          googleSub: UID,
        });
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown instanceof Error, 'the gate must throw with no keys at all');
      assert.equal((thrown as { code?: unknown }).code, NO_PROVIDER_KEYS_CODE);
      assert.equal((thrown as Error).message, NO_PROVIDER_KEYS_MESSAGE);
    });

    // --- loadSecrets propagation -----------------------------------------
    await check('loadSecrets: a coded pool-read failure propagates, it is not swallowed to "no pool keys"', async () => {
      const fake = new FakeFirestore();
      fake.state.failGetTimes = 100;
      setUserKeyPoolsCloudHandleForTests({ db: fake as unknown as Firestore, uid: UID });
      await assert.rejects(
        () => loadSecrets(UID, { failOnPoolReadError: true }),
        (err: unknown) => isKeyPoolReadFailed(err),
      );
    });

    await check('loadSecrets: a healthy empty pool resolves with no pool keys and no throw (control)', async () => {
      const fake = new FakeFirestore();
      setUserKeyPoolsCloudHandleForTests({ db: fake as unknown as Firestore, uid: UID });
      const secrets = await loadSecrets(UID);
      assert.ok(Array.isArray(secrets));
      assert.equal(secrets.filter((s) => s.id.startsWith('pool-')).length, 0, 'no pool keys in a healthy empty pool');
    });
  } finally {
    setUserKeyPoolsCloudHandleForTests(null);
    setEnv('RENDER_EXTERNAL_URL', savedRenderUrl);
    setEnv('NODE_ENV', savedNodeEnv);
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`\ntest-pool-read-retry: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-pool-read-retry: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
