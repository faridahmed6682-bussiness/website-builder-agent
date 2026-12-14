// AUDIT PASS3 F7b (C13 + C27) regression tests.
// Run: npx tsx server/agent/__tests__/test-audit-pass3-f7b.ts
// Covers the Highs behaviourally: C13-H1 bulk result mapping
// (both contracts + hint ellipsis), C13-H2 env/secrets shadowing
// the deletable pool row, C27-H1 cloud pagehide uid binding.
// No key values are asserted in any returned row.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-pass3-f7b-'));
process.chdir(TMP_DIR);

const UID = 'firebase-uid-pass3-f7b-00000000000001';
const GEM = `AIza${'A'.repeat(31)}WXYZ`;
const GEM2 = `AIza${'C'.repeat(31)}PQRS`;
const GROQ = `gsk_${'B'.repeat(40)}`;
process.env.GEMINI_API_KEYS = GEM; // env copy shadows pool (H2)
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEY;
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.KEY_POOL_ENCRYPTION_KEY = 'aa'.repeat(32);

fs.mkdirSync(path.join(TMP_DIR, 'data'), { recursive: true });
// Duplicate-id dashboard rows (C13-M6) with distinct values.
fs.writeFileSync(path.join(TMP_DIR, 'data', 'router-keys.json'), JSON.stringify([
  { provider: 'openrouter', key: `sk-or-v1-${'d'.repeat(40)}`, id: 'dashboard-dup-1', addedBy: 'pair-owner' },
  { provider: 'openrouter', key: `sk-or-v1-${'e'.repeat(40)}`, id: 'dashboard-dup-1', addedBy: 'pair-owner' },
]));
// Secrets copies of the same values that live in the pool.
fs.writeFileSync(path.join(TMP_DIR, '.secrets.json'), JSON.stringify([
  { provider: 'gemini', apiKey: GEM, name: 'secrets gem', googleSub: UID },
  { provider: 'groq', apiKey: GROQ, name: 'secrets groq', googleSub: UID },
]));

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

// --- C13-H1: bulk result mapping, both contracts -------------------
const { applyBulkChunkResults, normalizeBulkHint } = await import('../../../src/lib/bulkKeyResults.ts');
type BulkRow = import('../../../src/lib/bulkKeyResults.ts').BulkKeyResultRow;

await check('C13-H1 index contract: added stays added, exists stays exists', () => {
  const results = [
    { provider: 'gemini', hint: 'AIza…', status: 'failed' as const, message: '…' },
    { provider: 'gemini', hint: 'AIza…', status: 'failed' as const, message: '…' },
  ];
  const items = [
    { resultIdx: 0, provider: 'gemini', hint: 'AIza…' },
    { resultIdx: 1, provider: 'gemini', hint: 'AIza…' },
  ];
  const ok = applyBulkChunkResults(results, items, {
    added: [{ index: 0, id: 'pool-gemini-key-1', hint: 'AIza' }],
    rejected: [{ index: 1, status: 'exists', reason: 'This key is already in the pool.', hint: 'AIza…' }],
  });
  assert.strictEqual(ok, true);
  assert.strictEqual(results[0].status, 'added');
  assert.strictEqual(results[1].status, 'exists');
});

await check('C13-H1 added wins over a conflicting rejected row', () => {
  const results = [{ provider: 'gemini', hint: 'AIza…', status: 'failed' as const }];
  applyBulkChunkResults(results, [{ resultIdx: 0, provider: 'gemini', hint: 'AIza…' }], {
    added: [{ index: 0 }],
    rejected: [{ index: 0, status: 'exists', reason: 'already' }],
  });
  assert.strictEqual(results[0].status, 'added');
});

await check('C13-H1 hint-only contract: ellipsis mismatch still matches', () => {
  assert.strictEqual(normalizeBulkHint('AIza…'), 'AIza');
  assert.strictEqual(normalizeBulkHint('AIza'), 'AIza');
  const results = [
    { provider: 'gemini', hint: 'AIza…', status: 'failed' as const },
    { provider: 'groq', hint: 'gsk_…', status: 'failed' as const },
  ];
  const ok = applyBulkChunkResults(results, [
    { resultIdx: 0, provider: 'gemini', hint: 'AIza…' },
    { resultIdx: 1, provider: 'groq', hint: 'gsk_…' },
  ], {
    added: [{ provider: 'gemini', hint: 'AIza' }], // no ellipsis, no index
    rejected: [{ provider: 'groq', hint: 'gsk_', status: 'failed', reason: 'bad' }],
  });
  assert.strictEqual(ok, true);
  assert.strictEqual(results[0].status, 'added');
  assert.strictEqual(results[1].status, 'failed');
});

await check('C13-H1 results[] contract + unmentioned = unconfirmed', () => {
  const results: BulkRow[] = [
    { provider: 'gemini', hint: 'AIza…', status: 'failed' },
    { provider: 'gemini', hint: 'AIza…', status: 'failed' },
  ];
  applyBulkChunkResults(results, [
    { resultIdx: 0, provider: 'gemini', hint: 'AIza…' },
    { resultIdx: 1, provider: 'gemini', hint: 'AIza…' },
  ], { results: [{ index: 0, id: 'x' }] });
  assert.strictEqual(results[0].status, 'added');
  assert.strictEqual(results[1].status, 'failed');
  assert.ok(results[1].message?.includes('Keys'));
  assert.strictEqual(applyBulkChunkResults([], [], { nope: true }), false);
});

// --- C27-H1: cloud flush uid binding -------------------------------
const cloud = await import('../../../src/lib/cloudSessionSync.ts');
await check('C27-H1 pagehide flush only for the token owner', () => {
  const base = { signedOutIntent: false, deleted: false };
  assert.strictEqual(cloud.shouldFlushCloudSnapshot({ ...base, ownerUid: 'a', cachedUid: 'a' }), true);
  // B snapshot under A's cached token: never.
  assert.strictEqual(cloud.shouldFlushCloudSnapshot({ ...base, ownerUid: 'b', cachedUid: 'a' }), false);
  // After sign-out intent: never, even for the same uid.
  assert.strictEqual(cloud.shouldFlushCloudSnapshot({ ownerUid: 'a', cachedUid: 'a', signedOutIntent: true, deleted: false }), false);
  assert.strictEqual(cloud.shouldFlushCloudSnapshot({ ...base, ownerUid: null, cachedUid: 'a' }), false);
  assert.strictEqual(cloud.shouldFlushCloudSnapshot({ ...base, ownerUid: 'a', cachedUid: null }), false);
});

// --- C27 intent listeners / storage sync ---------------------------
const auth = await import('../../../src/lib/useGoogleAuth.ts');
await check('C27-H1/L3 intent mark notifies, storage sync adopts', () => {
  let notified = 0;
  const off = auth.onSignedOutIntent(() => { notified += 1; });
  auth.markSignedOutIntent();
  assert.strictEqual(notified, 1);
  assert.strictEqual(auth.hasSignedOutIntent(), true);
  auth.syncSignedOutIntentFromStorage(null); // other tab signed in
  assert.strictEqual(auth.hasSignedOutIntent(), false);
  auth.syncSignedOutIntentFromStorage('1');
  assert.strictEqual(auth.hasSignedOutIntent(), true);
  assert.strictEqual(notified, 2);
  off();
  auth.clearSignedOutIntent();
  assert.strictEqual(auth.hasSignedOutIntent(), false);
});

await check('C27-M4 tracked alignments are all awaited', async () => {
  let settled = 0;
  void auth.trackGoogleAlignment(new Promise((r) => { setTimeout(() => { settled += 1; r(null); }, 20); }));
  void auth.trackGoogleAlignment(new Promise((r) => { setTimeout(() => { settled += 1; r(null); }, 40); }));
  await auth.waitForGoogleAlignments();
  assert.strictEqual(settled, 2);
});

await check('C27-L4 withAuthTimeout resolves value and fallback', async () => {
  assert.strictEqual(await auth.withAuthTimeout(Promise.resolve(7), 1000, 0), 7);
  assert.strictEqual(
    await auth.withAuthTimeout(new Promise<number>(() => {}), 20, 9),
    9,
  );
});

// --- C13-H2/M6/L5: status dedupe priority --------------------------
class FakeSnapshot {
  constructor(private readonly dataObj: Record<string, unknown> | null) {}
  get exists(): boolean { return this.dataObj !== null; }
  data(): Record<string, unknown> | null {
    return this.dataObj ? JSON.parse(JSON.stringify(this.dataObj)) as Record<string, unknown> : null;
  }
}
class FakeDocRef {
  constructor(private readonly store: Map<string, Record<string, unknown>>, private readonly p: string) {}
  collection(name: string): FakeCollectionRef { return new FakeCollectionRef(this.store, `${this.p}/${name}`); }
  async get(): Promise<FakeSnapshot> { return new FakeSnapshot(this.store.get(this.p) ?? null); }
  async set(data: Record<string, unknown>): Promise<void> {
    this.store.set(this.p, JSON.parse(JSON.stringify(data)) as Record<string, unknown>);
  }
  async delete(): Promise<void> { this.store.delete(this.p); }
}
class FakeCollectionRef {
  constructor(private readonly store: Map<string, Record<string, unknown>>, private readonly p: string) {}
  doc(id: string): FakeDocRef { return new FakeDocRef(this.store, `${this.p}/${id}`); }
}
class FakeFirestore {
  readonly store = new Map<string, Record<string, unknown>>();
  collection(name: string): FakeCollectionRef { return new FakeCollectionRef(this.store, name); }
  async runTransaction<T>(fn: (tx: {
    get: (ref: FakeDocRef) => Promise<FakeSnapshot>;
    set: (ref: FakeDocRef, data: Record<string, unknown>) => Promise<void>;
  }) => Promise<T>): Promise<T> {
    return fn({ get: (ref) => ref.get(), set: (ref, data) => ref.set(data) });
  }
}

const pools = await import('../userKeyPools.ts');
pools.setUserKeyPoolsCloudHandleForTests({ db: new FakeFirestore(), uid: UID } as never);
await pools.addKeysToPool(UID, 'gemini', [{ key: GEM, name: 'pool gem' }, { key: GEM2, name: 'pool gem2' }]);
await pools.addKeysToPool(UID, 'groq', [{ key: GROQ, name: 'pool groq' }]);

const registry = await import('../pairingRegistry.ts');
registry.registerPairing('pair-owner', { claimOwnerIfNone: true });

const routerKeys = await import('../../router/keys.ts');
await check('C13-H2 pool row wins over env+secrets copies (deletable, toggle-visible)', async () => {
  const list = await routerKeys.routerKeyStatus('pair-owner', UID);
  const gemini = list.filter((k) => k.provider === 'gemini');
  // GEM once (pool, not env/secrets) + GEM2 once.
  assert.strictEqual(gemini.length, 2);
  const shadowed = gemini.find((k) => k.hint === '…WXYZ');
  assert.ok(shadowed, 'shadowed key row present');
  assert.strictEqual(shadowed.source, 'pool');
  assert.ok(shadowed.id.startsWith('pool-gemini-'));
  const groq = list.filter((k) => k.provider === 'groq');
  assert.strictEqual(groq.length, 1);
  assert.strictEqual(groq[0].source, 'pool');
  assert.ok(!JSON.stringify(list).includes(GEM));
  assert.ok(!JSON.stringify(list).includes(GROQ));
});

await check('C13-M6 status ids are deletable (no status/client mangling)', async () => {
  const list = await routerKeys.routerKeyStatus('pair-owner', UID);
  const dup = list.filter((k) => k.provider === 'openrouter');
  assert.strictEqual(dup.length, 2);
  // Load-time uniquification is the in-memory id delete looks up;
  // status must return it verbatim so Remove finds the row.
  assert.strictEqual(new Set(dup.map((k) => k.id)).size, 2);
  assert.strictEqual(await routerKeys.removeRouterKey(dup[1].id, 'pair-owner', UID), 'ok');
});

// --- Source pins for the client/server wiring ----------------------
const read = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf-8');
await check('wiring pins: toggle, guards, tombstone, authRejected', () => {
  const dash = read('src/components/Dashboard.tsx');
  assert.ok(dash.includes('ফ্রি লেন ব্যবহার করুন'));
  assert.ok(dash.includes('applyBulkChunkResults'));
  assert.ok(dash.includes('actionId'));
  assert.ok(dash.includes('keyMutationBusy'));
  const secrets = read('src/components/SecretsModal.tsx');
  assert.ok(secrets.includes('bulkStillValid'));
  assert.ok(secrets.includes('flushPending'));
  assert.ok(secrets.includes('180_000'));
  const hook = read('src/lib/useGoogleAuth.ts');
  assert.ok(hook.includes('authOpRef'));
  assert.ok(hook.includes('getFreshGoogleIdTokenWithUid'));
  assert.ok(hook.includes('fetchAuthJson'));
  assert.ok(hook.includes('x-google-align'));
  const server = read('server.ts');
  assert.ok(server.includes('authRejected: true'));
  assert.ok(server.includes('googleDisconnectTombstones'));
  // Pass3 merge: C13-M3 serialisation now lives in mutateSecrets (C02-M4 mutex).
  assert.ok(server.includes('mutateSecrets'));
  assert.ok(!server.includes('pairingId, uid: identity.uid'));
  const cloudSrc = read('src/lib/cloudSessionSync.ts');
  assert.ok(cloudSrc.includes('onSignedOutIntent(clearCloudSyncIdentityState)'));
  assert.ok(!cloudSrc.includes('let lastIdToken'));
});

console.log(`\n${String(passed)} checks passed`);
process.chdir(REPO_ROOT);
