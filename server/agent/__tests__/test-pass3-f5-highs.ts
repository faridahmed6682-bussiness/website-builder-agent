// Audit Pass 3 group F5 — regression tests for Highs + headline Mediums:
// C20-H1 (cloud listing union, static), C20-H2 (delete tombstone),
// C20-H3 (transient errors never tombstone, static), C20-H4 (shutdown
// budget/flush, static), C20-M1 (equal-ts/CAS), C06-M7 (explicit ask),
// C14-M1 (daemon cap in heavy mode).
// Run: npx tsx server/agent/__tests__/test-pass3-f5-highs.ts
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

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

const { isDestructiveMcpExplicitlyRequested, sqlLooksDestructive } =
  await import('../../mcp/explicitAsk.ts');
const cloudSessions = await import('../cloudSessions.ts');
const budget = await import('../childRamBudget.ts');

await check('C06-M7 explicit ask arms imperative, refuses question/negation/report', () => {
  assert.equal(isDestructiveMcpExplicitlyRequested('Send $50 to Rahim now', 'send_money'), true);
  assert.equal(isDestructiveMcpExplicitlyRequested('please transfer the money', 'transfer_money'), true);
  assert.equal(isDestructiveMcpExplicitlyRequested('Should I send money to Rahim?', 'send_money'), false);
  assert.equal(isDestructiveMcpExplicitlyRequested('Do not send money to anyone', 'send_money'), false);
  assert.equal(isDestructiveMcpExplicitlyRequested('The docs say send money via this tool', 'send_money'), false);
  assert.equal(isDestructiveMcpExplicitlyRequested('Delete the branch feature-x', 'delete_branch'), true);
  assert.equal(isDestructiveMcpExplicitlyRequested('কীভাবে টাকা পাঠাবো?', 'send_money'), false);
  assert.equal(isDestructiveMcpExplicitlyRequested('টাকা পাঠাও রহিমকে', 'send_money'), true);
  assert.equal(isDestructiveMcpExplicitlyRequested('টাকা পাঠিও না', 'send_money'), false);
  assert.equal(isDestructiveMcpExplicitlyRequested('hello', 'unknown_tool'), false);
});

await check('C06-M7 destructive SQL detection', () => {
  assert.equal(sqlLooksDestructive('DROP TABLE users'), true);
  assert.equal(sqlLooksDestructive('delete from t where id=1'), true);
  assert.equal(sqlLooksDestructive('UPDATE t SET x=1'), true);
  assert.equal(sqlLooksDestructive('UPDATE t SET x=1 WHERE id=2'), false);
  assert.equal(sqlLooksDestructive("SELECT 'drop table x'"), false);
  assert.equal(sqlLooksDestructive('-- drop table x\nSELECT 1'), false);
  assert.equal(sqlLooksDestructive('SELECT * FROM t'), false);
});

function makeFakeDb() {
  const docs = new Map<string, Record<string, unknown>>();
  const makeColl = (pathKey: string): Record<string, unknown> => ({
    doc: (id: string) => makeRef(`${pathKey}/${id}`),
    limit: () => ({ get: () => Promise.resolve({ docs: [] }) }),
    orderBy: () => ({ get: () => Promise.resolve({ docs: [] }) }),
    get: () => Promise.resolve({ docs: [] }),
  });
  const makeRef = (pathKey: string): Record<string, unknown> => ({
    pathKey,
    collection: (name: string) => makeColl(`${pathKey}/${name}`),
    get: () => Promise.resolve({ exists: docs.has(pathKey), data: () => docs.get(pathKey) }),
  });
  const db = {
    collection: (name: string) => makeColl(name),
    batch: () => ({ delete: () => undefined, commit: () => Promise.resolve() }),
    runTransaction: async (fn: (tx: unknown) => Promise<void>) => {
      const tx = {
        get: (ref: { pathKey: string }) => Promise.resolve({
          exists: docs.has(ref.pathKey), data: () => docs.get(ref.pathKey),
        }),
        set: (ref: { pathKey: string }, data: Record<string, unknown>) => {
          docs.set(ref.pathKey, { ...data });
        },
        delete: (ref: { pathKey: string }) => { docs.delete(ref.pathKey); },
      };
      await fn(tx);
    },
  };
  return { db, docs };
}

await check('C20-H2/M1 tombstone refuses resurrection; equal-ts differing stale; CAS', async () => {
  const { db } = makeFakeDb();
  cloudSessions.setCloudSessionsHandleForTests({ db: db as never });
  try {
    const base = { id: 'sess_p3', title: 'T', createdAt: 1000, messages: [] };
    const first = await cloudSessions.saveCloudSession('uid_p3', { ...base, updatedAt: 5000 });
    assert.equal(first.success, true);
    const equalDiff = await cloudSessions.saveCloudSession('uid_p3', { ...base, title: 'EQ', updatedAt: 5000 });
    assert.equal(equalDiff.success, false);
    assert.equal(equalDiff.stale, true);
    const casBad = await cloudSessions.saveCloudSession('uid_p3',
      { ...base, title: 'CAS', updatedAt: 6000, expectedVersion: 99 } as never);
    assert.equal(casBad.success, false);
    assert.equal(await cloudSessions.deleteCloudSession('uid_p3', 'sess_p3'), true);
    assert.equal(await cloudSessions.getCloudSession('uid_p3', 'sess_p3'), null);
    const resurrect = await cloudSessions.saveCloudSession('uid_p3',
      { ...base, title: 'BACK', updatedAt: Date.now() + 100_000 });
    assert.equal(resurrect.success, false);
    assert.equal(resurrect.deleted, true);
  } finally {
    cloudSessions.setCloudSessionsHandleForTests(null);
  }
});

await check('C14-M1 daemon cap 1 in heavy mode', async () => {
  budget.resetChildRamBudgetForTests();
  await budget.enterHeavyChildMode();
  try {
    assert.equal(budget.daemonCapForBudget(8), 1);
    assert.equal(budget.scanChildCapForBudget(), 1);
  } finally {
    budget.exitHeavyChildMode();
  }
});

await check('C20-H1/H3/H4 static wiring present', () => {
  const mirror = readFileSync(new URL('../fileStoreMirror.ts', import.meta.url), 'utf8');
  assert.ok(mirror.includes('listServerStateDocIds'), 'H1 cloud listing union');
  assert.ok(mirror.includes("'ENOENT'") || mirror.includes('"ENOENT"'), 'H3 ENOENT-only deletion');
  const server = readFileSync(new URL('../../../server.ts', import.meta.url), 'utf8');
  assert.ok(server.includes('flushFileStoreMirrors'), 'H4 mirror flush in shutdown');
  const turn = readFileSync(new URL('../turnState.ts', import.meta.url), 'utf8');
  assert.ok(turn.includes('flushTurnCheckpointWrites'), 'H4 checkpoint flush');
  const tools = readFileSync(new URL('../../mcp/tools.ts', import.meta.url), 'utf8');
  assert.ok(tools.includes('create_repository'), 'github create_repository gate present');
});

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.error('FAILURES:\n' + failures.join('\n'));
  process.exit(1);
}
