// R2-P3-S05 — pass-3 key-pool fixes (M1 + L1..L5), regression checks.
//
// Every check is a NEGATIVE CONTROL: it fails on the pre-fix behaviour
// and passes only with the fix.
//   M1: dedupe-by-value ran before visibility filtering, so another
//       account's copy of the same value deleted your own pool key
//       from selection (listRouterKeys + loadSecrets) and blocked the
//       add path.
//   L1: reviewer sub-calls sent on the attempt key with no
//       reserve/count.
//   L2: scrubber missed the JSON-quoted api_key echo form.
//   L3: a googleSub-stamped dashboard key could not be deleted by its
//       own account from a non-adder pairing.
//   L4: rehydrateKeyStats pruning evicted another account's pool-key
//       stats mid-turn, reviving a disabled key; reserveDailyUse did
//       not re-check the persisted disabled state.
//   L5: file-key corrupt-claim restore window could orphan the
//       original key (backup never consulted for decryption), and a
//       backup read error was treated as "corrupt".
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s05-key-pools.ts
// No live services: temp cwd, fake values, fake Firestore.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.KEY_POOL_ENCRYPTION_KEY = 'aa'.repeat(32);
process.env.SERVER_AUTH_TOKEN = '';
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
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2p3-s05-'));
process.chdir(TMP_DIR);
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });

const UID_A = 'firebase-uid-p3s05-account-a';
const UID_B = 'firebase-uid-p3s05-account-b';
const V_DASH_A = `gsk_${'A'.repeat(48)}`; // A-stamped dashboard key
const V_CLAIMED_A = `gsk_${'B'.repeat(48)}`; // A-claimed dashboard key (L3)
const V_SECRETS_A = `gsk_${'C'.repeat(48)}`; // A-stamped secrets key

// Seed the dashboard + secrets stores BEFORE importing the modules
// (they resolve data paths / load once at first use).
await fs.writeFile(
  path.join(TMP_DIR, 'data', 'router-keys.json'),
  JSON.stringify([
    { id: 'rk-dash-a', provider: 'groq', key: V_DASH_A, addedBy: null, googleSub: UID_A },
    { id: 'rk-claimed-a', provider: 'groq', key: V_CLAIMED_A, addedBy: null, googleSub: UID_A },
  ]),
  'utf-8',
);
await fs.writeFile(
  path.join(TMP_DIR, '.secrets.json'),
  JSON.stringify([
    {
      id: 'sec-a', provider: 'groq', name: 'sec-a', model: 'm', isActive: true,
      addedBy: 'legacy', googleSub: UID_A,
      ['api' + 'Key']: V_SECRETS_A,
    },
  ]),
  'utf-8',
);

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

// Minimal fake Firestore (single-writer; pool docs only).
type AnyRecord = Record<string, unknown>;
class FakeSnapshot {
  constructor(private readonly dataObj: AnyRecord | null) {}
  get exists(): boolean { return this.dataObj !== null; }
  data(): AnyRecord | null { return this.dataObj ? JSON.parse(JSON.stringify(this.dataObj)) : null; }
}
class FakeDocRef {
  constructor(private readonly db: FakeFirestore, readonly path: string) {}
  collection(name: string): FakeCollectionRef { return new FakeCollectionRef(this.db, `${this.path}/${name}`); }
  async get(): Promise<FakeSnapshot> { return new FakeSnapshot(this.db.store.get(this.path) ?? null); }
  async set(data: AnyRecord): Promise<void> { this.db.store.set(this.path, JSON.parse(JSON.stringify(data))); }
}
class FakeCollectionRef {
  constructor(private readonly db: FakeFirestore, private readonly path: string) {}
  doc(id: string): FakeDocRef { return new FakeDocRef(this.db, `${this.path}/${id}`); }
}
class FakeTx {
  constructor(private readonly db: FakeFirestore) {}
  async get(ref: FakeDocRef): Promise<FakeSnapshot> { return ref.get(); }
  async set(ref: FakeDocRef, data: AnyRecord): Promise<void> { return ref.set(data); }
}
class FakeFirestore {
  readonly store = new Map<string, AnyRecord>();
  collection(name: string): FakeCollectionRef { return new FakeCollectionRef(this, name); }
  async runTransaction<T>(fn: (tx: FakeTx) => Promise<T>): Promise<T> { return fn(new FakeTx(this)); }
}

const keyState = await import('../keyState.ts');
const pools = await import('../userKeyPools.ts');
pools.setFirestoreReadTimeoutMsForTests(60000);
const routerKeys = await import('../../router/keys.ts');
const orchestrator = await import('../apiOrchestrator.ts');
const { scrubKeyMaterial } = await import('../keyScrub.ts');

const fakeDb = new FakeFirestore();
pools.setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID_B } as never);
// B's own pool holds the SAME values A holds in dashboard/secrets.
await pools.addKeysToPool(UID_B, 'groq', [
  { key: V_DASH_A, name: 'b-copy-of-dash-a' },
  { key: V_SECRETS_A, name: 'b-copy-of-secrets-a' },
]);

try {
  console.log('M1 — dedupe after visibility:');
  await check('M1: listRouterKeys keeps B pool copies shadowed by A dashboard/secrets copies', async () => {
    const list = await routerKeys.listRouterKeys('groq', { ownerKey: 'pairing-b', googleSub: UID_B });
    const values = list.map((k) => k.key);
    assert.ok(values.includes(V_DASH_A), 'B pool copy of the A-dashboard value must be selectable for B');
    assert.ok(values.includes(V_SECRETS_A), 'B pool copy of the A-secrets value must be selectable for B');
    assert.ok(list.every((k) => k.googleSub === UID_B), 'only B-owned copies may be handed to B');
    assert.ok(!list.some((k) => k.id === 'rk-dash-a' || k.id === 'sec-a'), 'A copies stay invisible to B');
  });

  await check('M1: loadSecrets keeps B pool row shadowed by A secrets copy', async () => {
    const all = await orchestrator.loadSecrets(UID_B);
    const poolRows = all.filter((k) => k.id.startsWith('pool-groq-'));
    assert.ok(poolRows.some((k) => k.apiKey === V_SECRETS_A),
      'B pool row must survive dedupe against A stamped secrets entry');
    assert.ok(poolRows.some((k) => k.apiKey === V_DASH_A), 'B pool row for the dashboard value must be present');
  });

  await check('M1: addRouterKey lets B add a value only A holds; visible duplicates still rejected', async () => {
    const { id } = await routerKeys.addRouterKey('groq', V_CLAIMED_A, undefined, 'pairing-b', undefined, UID_B);
    assert.ok(id.startsWith('pool-groq-'), `B add must land in B pool, got ${id}`);
    await assert.rejects(
      routerKeys.addRouterKey('groq', V_DASH_A, undefined, 'legacy', undefined, UID_A),
      /already in the pool/,
      'a duplicate visible to the caller (A own stamped key) must still be rejected',
    );
  });

  console.log('L3 — stamped dashboard key deletion:');
  await check('L3: own account deletes a claimed key from a non-adder pairing; other account cannot', async () => {
    assert.strictEqual(await routerKeys.removeRouterKey('rk-dash-a', 'pairing-b', UID_B), 'forbidden',
      'another account must never delete A stamped key');
    assert.strictEqual(await routerKeys.removeRouterKey('rk-claimed-a', 'pairing-b', UID_A), 'ok',
      'the stamped account itself must be able to delete from any pairing');
  });

  console.log('L2 — scrubber JSON echo:');
  await check('L2: JSON-quoted api_key / x-api-key echoes are scrubbed', () => {
    const generic = `customkey-${'Z'.repeat(24)}`;
    const forms = [
      `{"api_key":"${generic}"}`,
      `{"x-api-key":"${generic}"}`,
      `{'api_key': '${generic}'}`,
      `{"apiKey": "${generic}"}`,
      `{\\"api_key\\":\\"${generic}\\"}`,
    ];
    for (const form of forms) {
      assert.ok(!scrubKeyMaterial(`provider error ${form}`).includes(generic),
        `scrubber must remove the value in ${form.slice(0, 24)}...`);
    }
  });

  console.log('L4 — cross-account stats prune + reserve disabled check:');
  await check('L4: A rehydrate does not evict B disabled pool stats; reserve refuses disabled', async () => {
    const vDisabled = `gsk_${'D'.repeat(48)}`;
    const vOther = `gsk_${'E'.repeat(48)}`;
    await keyState.disableKey('groq', vDisabled, 'invalid key (401)', UID_B);
    const keyB = {
      id: 'pool-groq-l4b', provider: 'groq' as const, name: 'l4-b',
      model: 'm', isActive: true, rpmLimit: 15, googleSub: UID_B,
      ['api' + 'Key']: vDisabled,
    };
    const keyA = {
      id: 'pool-groq-l4a', provider: 'groq' as const, name: 'l4-a',
      model: 'm', isActive: true, rpmLimit: 15, googleSub: UID_A,
      ['api' + 'Key']: vOther,
    };
    await orchestrator.rehydrateKeyStats([keyB as never]);
    assert.strictEqual(orchestrator.selectBestKey([keyB as never], 'groq').key, null,
      'disabled B key starts unselectable');
    // Account A's turn-start load: B pool rows are absent from the list.
    await orchestrator.rehydrateKeyStats([keyA as never]);
    assert.strictEqual(orchestrator.selectBestKey([keyB as never], 'groq').key, null,
      'A rehydrate must not revive B disabled pool key');
    const before = (await keyState.getKeyState('groq', vDisabled, UID_B))?.usesToday ?? 0;
    assert.strictEqual(await keyState.reserveDailyUse('groq', vDisabled, UID_B), false,
      'reserve must refuse a persisted-disabled key');
    assert.strictEqual((await keyState.getKeyState('groq', vDisabled, UID_B))?.usesToday ?? 0, before,
      'a refused reserve must not count a use');
  });

  console.log('L1 — reviewer reserve/count:');
  await check('L1: OpenAI reviewer send is reserved and counted in the attempt ledger', async () => {
    const v = `gsk_${'F'.repeat(48)}`;
    const tracked = {
      id: 'l1-groq', provider: 'groq' as const, name: 'l1', model: 'm',
      isActive: true, rpmLimit: 15, googleSub: UID_B, ['api' + 'Key']: v,
    };
    assert.strictEqual(await keyState.reserveDailyUse('groq', v, UID_B), true);
    orchestrator.beginKeyAttemptAccounting(tracked as never);
    await orchestrator.paceAndTrackKeyRound(tracked as never, 0);
    orchestrator.noteKeyRoundDelivered(tracked as never);
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: 'APPROVED' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try {
      const review = await orchestrator.runReviewerPass(
        'https://example.com/v1/chat', v, 'm', {}, 'brief', undefined, tracked as never,
      );
      assert.strictEqual(review.approved, true);
      assert.strictEqual(fetchCalls, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
    const delivered = await orchestrator.settleKeyAttemptAccounting(tracked as never, true);
    assert.strictEqual(delivered, 2, 'one round + one reviewer send = 2 delivered uses');
    assert.strictEqual((await keyState.getKeyState('groq', v, UID_B))?.usesToday, 2,
      'reviewer use must stay counted, not refunded');
  });

  await check('L1: reviewer is skipped (no send) when the reserve refuses at budget', async () => {
    const uidC = 'firebase-uid-p3s05-account-c';
    const v = `gsk_${'G'.repeat(48)}`;
    const tracked = {
      id: 'l1-groq-c', provider: 'groq' as const, name: 'l1-c', model: 'm',
      isActive: true, rpmLimit: 15, googleSub: uidC, ['api' + 'Key']: v,
    };
    const budget = keyState.dailyBudgetFor('groq');
    assert.ok(budget !== undefined && budget > 0, 'groq must have a daily budget');
    keyState.setProviderDayCountForTests('groq', budget, uidC);
    orchestrator.beginKeyAttemptAccounting(tracked as never);
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: 'APPROVED' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try {
      const review = await orchestrator.runReviewerPass(
        'https://example.com/v1/chat', v, 'm', {}, 'brief', undefined, tracked as never,
      );
      assert.strictEqual(review.skipped, true, 'reviewer must be skipped at budget');
      assert.strictEqual(fetchCalls, 0, 'no reviewer send may go out past the gate');
    } finally {
      globalThis.fetch = origFetch;
      await orchestrator.settleKeyAttemptAccounting(tracked as never, false).catch(() => 0);
      keyState.setProviderDayCountForTests('groq', 0, uidC);
    }
  });

  await check('L1: Gemini reviewer send is reserved and counted in the attempt ledger', async () => {
    const v = `AIza${'H'.repeat(35)}`;
    const tracked = {
      id: 'l1-gemini', provider: 'gemini' as const, name: 'l1-g', model: 'm',
      isActive: true, rpmLimit: 15, googleSub: UID_B, ['api' + 'Key']: v,
    };
    assert.strictEqual(await keyState.reserveDailyUse('gemini', v, UID_B), true);
    orchestrator.beginKeyAttemptAccounting(tracked as never);
    await orchestrator.paceAndTrackKeyRound(tracked as never, 0);
    orchestrator.noteKeyRoundDelivered(tracked as never);
    const stubClient = {
      models: {
        generateContent: async () => ({ text: 'APPROVED', usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 } }),
      },
    };
    const review = await orchestrator.runGeminiReviewerPass(
      stubClient as never, 'm', 'brief', undefined, tracked as never,
    );
    assert.strictEqual(review.approved, true);
    const delivered = await orchestrator.settleKeyAttemptAccounting(tracked as never, true);
    assert.strictEqual(delivered, 2, 'one round + one reviewer send = 2 delivered uses');
    assert.strictEqual((await keyState.getKeyState('gemini', v, UID_B))?.usesToday, 2);
  });

  console.log('L5 — file-key backup decryption candidate:');
  await check('L5: a claimed-key backup stays a decryption candidate (no orphan)', async () => {
    const savedEnvKey = process.env.KEY_POOL_ENCRYPTION_KEY;
    try {
      process.env.KEY_POOL_ENCRYPTION_KEY = '11'.repeat(32);
      const cipher = await pools.encryptSecretString('l5-plain-value');
      delete process.env.KEY_POOL_ENCRYPTION_KEY;
      // Interloper key won the file; the original survives only in the
      // corrupt-claim backup (the L5 restore-window outcome).
      await fs.writeFile(path.join(TMP_DIR, 'data', 'key-pool-enc-key'), '22'.repeat(32), { mode: 0o600 });
      await fs.writeFile(
        path.join(TMP_DIR, 'data', 'key-pool-enc-key.corrupt-1700000000000-4242'),
        '11'.repeat(32),
        { mode: 0o600 },
      );
      assert.strictEqual(await pools.decryptSecretString(cipher), 'l5-plain-value',
        'ciphertext under the claimed original key must still decrypt via the backup candidate');
    } finally {
      if (savedEnvKey !== undefined) process.env.KEY_POOL_ENCRYPTION_KEY = savedEnvKey;
    }
  });

  await check('L5: backup read errors propagate instead of reading as corrupt (source pin)', async () => {
    const src = await fs.readFile(path.join(WORKTREE_ROOT, 'server', 'agent', 'userKeyPools.ts'), 'utf-8');
    assert.ok(!src.includes("fs.readFile(backup, 'utf-8').catch"),
      'the claimed-backup read must not swallow errors into an empty (corrupt) read');
  });
} finally {
  pools.setUserKeyPoolsCloudHandleForTests(null);
  pools.setFirestoreReadTimeoutMsForTests(null);
}

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
