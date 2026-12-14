// Audit Pass 2 group F5 — regression tests for the High findings
// (B06-H1, B14-H1, B20-H4) plus B20-L4 trim. B20-H1/H2/H3/H5/H6 are
// covered by the durable-registries/file-mirror suites' shapes and
// the ordered-shutdown wiring in server.ts (static); the pure-logic
// cores that can run without live Firestore are exercised here.
//
// Run: npx tsx server/agent/__tests__/test-pass2-f5-highs.ts
import assert from 'node:assert';

process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';

let checks = 0;
const failures: string[] = [];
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

const budget = await import('../childRamBudget.ts');
const { McpClientManager } = await import('../../mcp/client.ts');
const cloudSessions = await import('../cloudSessions.ts');
const { trimTurnRecordForCloud } = await import('../durableTurnStore.ts');

// B14-H1: joint child-process RAM budget caps + eviction listener.
await check('B14-H1 heavy mode caps scan/daemon and notifies listeners', async () => {
  budget.resetChildRamBudgetForTests();
  assert.equal(budget.scanChildCapForBudget(), 2);
  assert.equal(budget.daemonCapForBudget(8), 8);
  let notified = 0;
  const off = budget.onHeavyChildModeChange((heavy) => { if (heavy) notified += 1; });
  await budget.enterHeavyChildMode();
  assert.equal(notified, 1);
  assert.equal(budget.isHeavyChildModeActive(), true);
  assert.equal(budget.scanChildCapForBudget(), 1);
  assert.equal(budget.daemonCapForBudget(8), 1); // C14-M1: heavy cap 1
  assert.equal(budget.daemonCapForBudget(3), 1);
  budget.exitHeavyChildMode();
  assert.equal(budget.isHeavyChildModeActive(), false);
  assert.equal(budget.scanChildCapForBudget(), 2);
  off();
});

// B06-H1: a manager created DURING heavy/verify mode starts capped.
await check('B06-H1 manager created during verify starts in verify RAM mode', async () => {
  budget.resetChildRamBudgetForTests();
  const normal = new McpClientManager();
  assert.equal(normal.verifyRamModeActive(), false);
  await budget.enterHeavyChildMode();
  try {
    const during = new McpClientManager();
    assert.equal(during.verifyRamModeActive(), true);
  } finally {
    budget.exitHeavyChildMode();
  }
});

// B20-H4: stale cloud PUT rejected, newer/equal accepted, version bumps.
await check('B20-H4 cloud session LWW rejects stale snapshot', async () => {
  const docs = new Map<string, Record<string, unknown>>();
  const makeRef = (pathKey: string): Record<string, unknown> => ({
    pathKey,
    collection: (name: string) => ({
      doc: (id: string) => makeRef(`${pathKey}/${name}/${id}`),
      // Pass2 merge: F1 quota scan reads coll.limit(500).get().
      limit: () => ({ get: () => Promise.resolve({ docs: [] }) }),
      get: () => Promise.resolve({ docs: [] }),
    }),
    get: () => Promise.resolve({
      exists: docs.has(pathKey),
      data: () => docs.get(pathKey),
    }),
  });
  const fakeDb = {
    collection: (name: string) => ({
      doc: (id: string) => makeRef(`${name}/${id}`),
    }),
    runTransaction: async (fn: (tx: unknown) => Promise<void>) => {
      const tx = {
        get: (ref: { pathKey: string }) => Promise.resolve({
          exists: docs.has(ref.pathKey),
          data: () => docs.get(ref.pathKey),
        }),
        set: (ref: { pathKey: string }, data: Record<string, unknown>) => { docs.set(ref.pathKey, { ...data }); },
        delete: (ref: { pathKey: string }) => { docs.delete(ref.pathKey); },
      };
      await fn(tx);
    },
  };
  cloudSessions.setCloudSessionsHandleForTests({ db: fakeDb as never });
  try {
    const base = {
      id: 'sess_f5', title: 'T', createdAt: 1000, messages: [],
    };
    const first = await cloudSessions.saveCloudSession('uid_f5', { ...base, updatedAt: 5000 });
    assert.equal(first.success, true);
    assert.equal(first.version, 1);
    const stale = await cloudSessions.saveCloudSession('uid_f5', { ...base, title: 'STALE', updatedAt: 4000 });
    assert.equal(stale.success, false);
    assert.equal(stale.stale, true);
    const stored = [...docs.values()][0];
    assert.equal(stored.title, 'T'); // stale write did not land
    const newer = await cloudSessions.saveCloudSession('uid_f5', { ...base, title: 'NEW', updatedAt: 6000 });
    assert.equal(newer.success, true);
    assert.equal(newer.version, 2);
    // C20-M1: equal timestamp + differing content is stale now.
    const equal = await cloudSessions.saveCloudSession('uid_f5', { ...base, title: 'EQ', updatedAt: 6000 });
    assert.equal(equal.success, false);
    assert.equal(equal.stale, true);
    const idempotent = await cloudSessions.saveCloudSession('uid_f5', { ...base, title: 'NEW', updatedAt: 6000 });
    assert.equal(idempotent.success, true);
  } finally {
    cloudSessions.setCloudSessionsHandleForTests(null);
  }
});

// B20-L4: oversized checkpoint trims to fit instead of disk-only.
await check('B20-L4 oversized turn checkpoint trims under cloud budget', () => {
  const record = {
    sessionId: 'sess_f5',
    status: 'running',
    updatedAt: Date.now(),
    committedText: 'x'.repeat(2_000_000),
    actionSteps: Array.from({ length: 200 }, (_, i) => ({ label: `step ${String(i)}`, detail: 'y'.repeat(2000) })),
    activityLogs: Array.from({ length: 200 }, () => 'z'.repeat(2000)),
  } as never;
  const trimmed = trimTurnRecordForCloud(record, 900_000);
  assert.ok(trimmed, 'trimmed record exists');
  assert.ok(JSON.stringify(trimmed).length <= 900_000);
  assert.equal((trimmed as { sessionId: string }).sessionId, 'sess_f5');
});

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.error('FAILURES:\n' + failures.join('\n'));
  process.exit(1);
}
