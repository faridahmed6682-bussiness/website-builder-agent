// MEM-L1 / MEM-L2 / MEM-L3 / MEM-M1 / MEM-L4 / MEM-L5
// (full-code audit, Phase 2).
//
// MEM-L1: saveChatTurn dedupes only a same-message retry (within 5 s),
// not a genuine repeat sent later.
// MEM-L2: chat/memory filenames hash the raw id (a/b, a:b, a b no longer
// share one file); pre-hash files stay readable via the legacy fallback.
// MEM-L3: factIdForText is a 16-hex SHA-256 prefix (was 8-hex FNV-1a).
// MEM-M1: syncDown's skip branch (local row newer) still merges
// cloud-only messages by id without touching local updatedAt/title.
// MEM-L4: a live call reserves one daily use before connecting and
// refunds it on setup failure (fake keyStore + fake Live socket).
// MEM-L5: Live usageMetadata is metered at close (provider totals when
// reported, labelled estimate otherwise).
//
// Run: npx tsx server/agent/__tests__/test-mem-others.ts (exit 0 = pass)
// No live services: all state lives in a temp cwd; the cloud is an
// in-memory fake Firestore; the Live socket is a fake.
import assert from 'node:assert';
import fs from 'node:fs';
import type { LiveConnectCallbacks, LiveConnectFn, LiveConnectInput, LiveRecorder } from '../voiceLive.ts';
import os from 'node:os';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-mem-others';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-mem-others-'));
await fs.promises.mkdir(path.join(tmpDir, 'data'), { recursive: true });
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const memory = await import('../memory.ts');
const dm = await import('../durableMemory.ts');
const { lastTurnUsage } = await import('../usage.ts');
const voiceLive = await import('../voiceLive.ts');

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
function chatsDir(): string {
  return path.join(tmpDir, 'data', 'chats');
}

// ---------------------------------------------------------------- MEM-L1
console.log('MEM-L1 — saveChatTurn dedupe window:');
async function craftChat(sessionId: string, lastAt: number): Promise<void> {
  await fs.promises.mkdir(chatsDir(), { recursive: true });
  await fs.promises.writeFile(
    path.join(chatsDir(), `${memory.chatFileStem(sessionId)}.json`),
    JSON.stringify({
      id: sessionId, title: 't', createdAt: lastAt - 1000, updatedAt: lastAt,
      messages: [{ role: 'user', text: 'hello', at: lastAt }],
    }),
    'utf-8',
  );
}
await check('a genuine repeat sent a minute later is kept', async () => {
  await craftChat('mem-l1-later', Date.now() - 60_000);
  await memory.saveChatTurn('mem-l1-later', 'hello', 'reply');
  const chat = await memory.loadChat('mem-l1-later');
  const hellos = (chat?.messages || []).filter((m) => m.role === 'user' && m.text === 'hello');
  assert.equal(hellos.length, 2, 'a repeat after 60 s must be stored, not deduped');
});
await check('a same-message retry within seconds is deduped', async () => {
  await craftChat('mem-l1-retry', Date.now());
  await memory.saveChatTurn('mem-l1-retry', 'hello', 'reply');
  const chat = await memory.loadChat('mem-l1-retry');
  const hellos = (chat?.messages || []).filter((m) => m.role === 'user' && m.text === 'hello');
  assert.equal(hellos.length, 1, 'an immediate retry must still dedupe');
  assert.ok((chat?.messages || []).some((m) => m.role === 'model' && m.text === 'reply'), 'the reply must still be stored');
});

// ---------------------------------------------------------------- MEM-L2
console.log('MEM-L2 — filename hash + legacy fallback:');
await check('ids that sanitise identically get distinct filenames', () => {
  const a = memory.chatFileStem('a/b');
  const b = memory.chatFileStem('a:b');
  const c = memory.chatFileStem('a b');
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  assert.notEqual(b, c);
  assert.ok(a.startsWith('a_b-') && b.startsWith('a_b-') && c.startsWith('a_b-'), 'the sanitised stem is kept, the hash disambiguates');
});
await check('colliding ids keep separate histories', async () => {
  await memory.saveChatTurn('a/b', 'from slash', 'ok-slash');
  await memory.saveChatTurn('a:b', 'from colon', 'ok-colon');
  const slash = await memory.loadChat('a/b');
  const colon = await memory.loadChat('a:b');
  assert.ok(slash?.messages.some((m) => m.text === 'from slash'), 'the slash chat must hold its own turn');
  assert.ok(!slash?.messages.some((m) => m.text === 'from colon'), 'the slash chat must not hold the colon turn');
  assert.ok(colon?.messages.some((m) => m.text === 'from colon'), 'the colon chat must hold its own turn');
  assert.ok(!colon?.messages.some((m) => m.text === 'from slash'), 'the colon chat must not hold the slash turn');
});
await check('a pre-hash legacy file stays readable', async () => {
  await fs.promises.mkdir(chatsDir(), { recursive: true });
  await fs.promises.writeFile(
    path.join(chatsDir(), 'mem-l2-legacy.json'),
    JSON.stringify({
      id: 'mem-l2-legacy', title: 'old', createdAt: 1000, updatedAt: 2000,
      messages: [{ role: 'user', text: 'old turn', at: 2000 }],
    }),
    'utf-8',
  );
  const chat = await memory.loadChat('mem-l2-legacy');
  assert.ok(chat?.messages.some((m) => m.text === 'old turn'), 'the legacy file must load through the fallback');
});

// ---------------------------------------------------------------- MEM-L3
console.log('MEM-L3 — factIdForText hash:');
await check('fact ids are 16-hex SHA-256 prefixes, deterministic and distinct', () => {
  const a = dm.factIdForText('  hello world  ');
  const b = dm.factIdForText('hello world');
  const c = dm.factIdForText('goodbye world');
  assert.equal(a, b, 'trimming must not change the id');
  assert.notEqual(a, c, 'different texts must differ');
  assert.ok(/^md-[0-9a-f]{16}$/.test(a), `id must be md- + 16 hex chars, got ${a}`);
});

// ---------------------------------------------------------------- MEM-M1
console.log('MEM-M1 — syncDown skip branch merges cloud-only messages:');
// In-memory fake Firestore (same shape as test-a20-memory-sync.ts).
type FakeDocSnap = { id: string; data: () => Record<string, unknown> };
class FakeRef {
  constructor(private readonly store: Map<string, unknown>, private readonly refPath: string) {}
  collection(name: string): FakeCollection { return new FakeCollection(this.store, `${this.refPath}/${name}`); }
  doc(id: string): FakeRef { return new FakeRef(this.store, `${this.refPath}/${id}`); }
  get(): Promise<{ exists: boolean; id: string; data: () => unknown }> {
    const data = this.store.get(this.refPath);
    const id = this.refPath.split('/').pop() || '';
    return Promise.resolve({ exists: data !== undefined, id, data: () => data });
  }
  set(data: Record<string, unknown>, opts?: { merge?: boolean }): Promise<void> {
    if (opts?.merge) {
      const prev = this.store.get(this.refPath);
      const base = prev && typeof prev === 'object' && !Array.isArray(prev) ? (prev as Record<string, unknown>) : {};
      this.store.set(this.refPath, { ...base, ...data });
    } else {
      this.store.set(this.refPath, { ...data });
    }
    return Promise.resolve();
  }
}
class FakeQuery {
  constructor(private readonly store: Map<string, unknown>, private readonly collPath: string, private readonly orderField: string | null = null, private readonly limitN: number | null = null, private readonly afterId: string | null = null) {}
  orderBy(field: string): FakeQuery { return new FakeQuery(this.store, this.collPath, field, this.limitN, this.afterId); }
  limit(n: number): FakeQuery { return new FakeQuery(this.store, this.collPath, this.orderField, n, this.afterId); }
  startAfter(doc: FakeDocSnap): FakeQuery { return new FakeQuery(this.store, this.collPath, this.orderField, this.limitN, doc.id); }
  get(): Promise<{ docs: FakeDocSnap[]; size: number }> {
    let docs: FakeDocSnap[] = [];
    for (const [key, value] of this.store) {
      if (!key.startsWith(`${this.collPath}/`)) continue;
      const rest = key.slice(this.collPath.length + 1);
      if (rest.includes('/')) continue;
      const record = value as Record<string, unknown>;
      docs.push({ id: rest, data: () => record });
    }
    if (this.orderField) {
      const field = this.orderField;
      docs = [...docs].sort((a, b) => {
        const av = typeof a.data()[field] === 'number' ? (a.data()[field] as number) : 0;
        const bv = typeof b.data()[field] === 'number' ? (b.data()[field] as number) : 0;
        return av - bv;
      });
    }
    if (this.afterId !== null) {
      const idx = docs.findIndex((d) => d.id === this.afterId);
      docs = idx >= 0 ? docs.slice(idx + 1) : [];
    }
    if (this.limitN !== null) docs = docs.slice(0, this.limitN);
    return Promise.resolve({ docs, size: docs.length });
  }
}
class FakeCollection extends FakeQuery {
  constructor(store: Map<string, unknown>, collPath: string) {
    super(store, collPath);
    this.storeRef = store;
    this.pathRef = collPath;
  }
  private readonly storeRef: Map<string, unknown>;
  private readonly pathRef: string;
  doc(id: string): FakeRef { return new FakeRef(this.storeRef, `${this.pathRef}/${id}`); }
}
class FakeFirestore {
  readonly store = new Map<string, unknown>();
  collection(name: string): FakeCollection { return new FakeCollection(this.store, name); }
}
function hashText(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
const fake = new FakeFirestore();
dm.setDurableMemoryCloudHandleForTests({ db: fake as never, uid: 'test-uid' });
await check('local-newer skip still merges cloud-only messages, keeps local updatedAt/title', async () => {
  const sessionId = 'mem-m1-conv';
  await memory.saveChatTurn(sessionId, 'hello from me', 'hello back');
  const local = await memory.loadChat(sessionId);
  assert.ok(local, 'local chat must exist');
  const localAt = local.messages[0].at;
  const localUpdatedAt = local.updatedAt;
  const localTitle = local.title;
  // Cloud row is OLDER than the local row (skip branch), but holds one
  // message the local lacks (written on another device) and one the
  // local already has (same derived id — must not duplicate).
  const convPath = `nexus_users/test-uid/conversations/${sessionId}`;
  fake.store.set(convPath, { title: 'Cloud title', createdAtMs: localAt - 10000, updatedAtMs: localUpdatedAt - 1000 });
  const overlapId = `site-${String(localAt)}-${hashText('user\nhello from me')}`;
  fake.store.set(`${convPath}/messages/${overlapId}`, { text: 'hello from me', role: 'user', createdAtMs: localAt });
  fake.store.set(`${convPath}/messages/cloud-only-msg-1`, { text: 'from the other device', role: 'model', createdAtMs: localAt + 500 });
  const down = await dm.syncDown('legacy');
  assert.ok(down.messages >= 1, `syncDown must report the merged cloud message, got ${JSON.stringify(down)}`);
  const after = await memory.loadChat(sessionId);
  assert.ok(after, 'local chat must still exist');
  assert.ok(after.messages.some((m) => m.text === 'from the other device'), 'the cloud-only message must be merged into the local chat');
  assert.equal(after.messages.filter((m) => m.text === 'hello from me').length, 1, 'the overlapping message must not duplicate');
  assert.equal(after.updatedAt, localUpdatedAt, 'the local updatedAt must be untouched (the local row still wins)');
  assert.equal(after.title, localTitle, 'the local title must be untouched');
});
dm.setDurableMemoryCloudHandleForTests(null);

// ------------------------------------------------------- MEM-L4 / MEM-L5
console.log('MEM-L4 / MEM-L5 — live-call reserve + usage metering:');
const FAKE_LIVE_KEY = 'fake-live-gemini-key';
class FakeKeyStore {
  leased = new Map<string, string>();
  reserves: string[] = [];
  refunds: string[] = [];
  successes: Array<{ key: string; opts?: { alreadyReserved?: boolean } }> = [];
  failures: string[] = [];
  isUsable(): Promise<boolean> { return Promise.resolve(true); }
  isOverBudget(): Promise<boolean> { return Promise.resolve(false); }
  lease(key: string, holder: string): Promise<boolean> {
    if (this.leased.get(key) && this.leased.get(key) !== holder) return Promise.resolve(false);
    this.leased.set(key, holder);
    return Promise.resolve(true);
  }
  release(key: string, holder: string): Promise<void> {
    if (this.leased.get(key) === holder) this.leased.delete(key);
    return Promise.resolve();
  }
  reserveDailyUse(key: string): Promise<boolean> { this.reserves.push(key); return Promise.resolve(true); }
  refundDailyUse(key: string): Promise<void> { this.refunds.push(key); return Promise.resolve(); }
  recordSuccess(key: string, opts?: { alreadyReserved?: boolean }): Promise<void> {
    this.successes.push({ key, opts });
    return Promise.resolve();
  }
  recordFailure(key: string): Promise<void> { this.failures.push(key); return Promise.resolve(); }
}
const fakeSocket = { readyState: 1, send: () => {}, close: () => {} } as never;
function fakeConnectLive(behavior: (call: { callbacks: LiveConnectCallbacks }) => void): LiveConnectFn {
  return async (input: LiveConnectInput) => {
    behavior({ callbacks: input.callbacks });
    return {
      sendRealtimeInput: () => {},
      sendClientContent: () => {},
      close: () => {},
    };
  };
}
const fakeRecorder: LiveRecorder = {
  saveTurn: () => Promise.resolve(),
  recordTurn: () => Promise.resolve(),
};
await check('MEM-L4: a live call reserves before connecting and consumes it on success', async () => {
  const store = new FakeKeyStore();
  const session = new voiceLive.VoiceLiveSession(fakeSocket, {
    watchdogMs: 5000,
    retryDelaysMs: [10, 10],
    models: ['gemini-3.8-flash'],
    listKeys: () => Promise.resolve([FAKE_LIVE_KEY]),
    keyStore: store,
    connectLive: fakeConnectLive(({ callbacks }) => {
      callbacks.onmessage({ setupComplete: true });
    }),
    recorder: fakeRecorder,
  }, 'mem-l4-ok', 'legacy');
  await session.start();
  assert.deepEqual(store.reserves, [FAKE_LIVE_KEY], 'one daily use must be reserved before the connect');
  assert.deepEqual(store.refunds, [], 'a successful setup must not refund');
  assert.equal(store.successes.length, 1, 'the successful call must record one success');
  assert.equal(store.successes[0].opts?.alreadyReserved, true, 'the success must consume the reservation (alreadyReserved), not count a second use');
  await session.close('test-done');
});
await check('MEM-L4: a failed setup refunds the reservation', async () => {
  const store = new FakeKeyStore();
  const session = new voiceLive.VoiceLiveSession(fakeSocket, {
    watchdogMs: 500,
    retryDelaysMs: [10, 10],
    models: ['gemini-3.8-flash'],
    listKeys: () => Promise.resolve([FAKE_LIVE_KEY]),
    keyStore: store,
    connectLive: fakeConnectLive(({ callbacks }) => {
      callbacks.onerror?.(new Error('connect boom'));
    }),
    recorder: fakeRecorder,
  }, 'mem-l4-fail', 'legacy');
  await session.start();
  assert.ok(store.reserves.length >= 1, 'the failed attempt must have reserved first');
  // The failover loop re-attempts until the watchdog deadline, so there
  // are several attempts — every reservation must be refunded, none kept.
  assert.ok(store.refunds.length >= 1, 'the failed setup must refund its reservation');
  assert.equal(store.refunds.length, store.reserves.length, 'every reserved use must be refunded on failure (no kept reservations)');
  assert.ok(store.refunds.every((k) => k === FAKE_LIVE_KEY), 'refunds must be for the attempted key');
  assert.equal(store.failures.length, 0, 'status-less setup failure must not park a healthy key (A08-12)');
  await session.close('test-done');
});
await check('MEM-L4: ending the call mid-connect refunds exactly once (no double refund)', async () => {
  const store = new FakeKeyStore();
  const session = new voiceLive.VoiceLiveSession(fakeSocket, {
    watchdogMs: 5000,
    retryDelaysMs: [10, 10],
    models: ['gemini-3.8-flash'],
    listKeys: () => Promise.resolve([FAKE_LIVE_KEY]),
    keyStore: store,
    // The connect never resolves — the attempt pends on the setup
    // waiter until close() settles it. Both the close-time refund and
    // the failover loop's refund block race the same flag; exactly one
    // of them may refund.
    connectLive: fakeConnectLive(() => {}),
    recorder: fakeRecorder,
  }, 'mem-l4-close-mid-connect', 'legacy');
  const startP = session.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await session.close('test-done');
  await startP;
  assert.ok(store.reserves.length >= 1, 'the attempt must have reserved first');
  assert.equal(store.refunds.length, store.reserves.length, 'ending mid-connect must refund exactly once (no leak, no double refund)');
});
await check('MEM-L5: usageMetadata is mapped through and metered at close', async () => {
  const mapped = voiceLive.mapLiveServerMessage({
    usageMetadata: { promptTokenCount: 100, responseTokenCount: 50, cachedContentTokenCount: 10, totalTokenCount: 150 },
  } as never);
  assert.deepEqual(mapped.usageMetadata, { promptTokenCount: 100, responseTokenCount: 50, cachedContentTokenCount: 10, totalTokenCount: 150 }, 'the Live usageMetadata must survive the message mapping');
  const store = new FakeKeyStore();
  let liveCallbacks: LiveConnectCallbacks | null = null;
  const session = new voiceLive.VoiceLiveSession(fakeSocket, {
    watchdogMs: 5000,
    retryDelaysMs: [10, 10],
    models: ['gemini-3.8-flash'],
    listKeys: () => Promise.resolve([FAKE_LIVE_KEY]),
    keyStore: store,
    connectLive: fakeConnectLive(({ callbacks }) => {
      liveCallbacks = callbacks;
      callbacks.onmessage({ setupComplete: true });
    }),
    recorder: fakeRecorder,
  }, 'mem-l5-conv', 'legacy');
  await session.start();
  assert.ok(liveCallbacks, 'the Live callbacks must be captured');
  // (tsc cannot see the closure assignment above, so read it via a cast.)
  const liveCb: LiveConnectCallbacks = liveCallbacks as LiveConnectCallbacks;
  liveCb.onmessage({ usageMetadata: { promptTokenCount: 1200, responseTokenCount: 300, cachedContentTokenCount: 100, totalTokenCount: 1500 } });
  liveCb.onmessage({ usageMetadata: { promptTokenCount: 1500, responseTokenCount: 420, cachedContentTokenCount: 100, totalTokenCount: 1920 } });
  await session.close('test-done');
  const usage = lastTurnUsage(session.getConversationId());
  assert.ok(usage, 'closing a live call must record its usage');
  assert.equal(usage.totals.promptTokens, 1500, 'the latest cumulative prompt total must be recorded');
  assert.equal(usage.totals.completionTokens, 420, 'the latest cumulative completion total must be recorded');
  assert.equal(usage.totals.estimated, false, 'provider-reported usage must not be labelled estimated');
  assert.ok((usage.totals.steps[0]?.note || '').includes('live-call'), 'the step must be labelled as a live call');
});
await check('MEM-L5: a call with no usageMetadata records a labelled estimate, not zero', async () => {
  const store = new FakeKeyStore();
  const session = new voiceLive.VoiceLiveSession(fakeSocket, {
    watchdogMs: 5000,
    retryDelaysMs: [10, 10],
    models: ['gemini-3.8-flash'],
    listKeys: () => Promise.resolve([FAKE_LIVE_KEY]),
    keyStore: store,
    connectLive: fakeConnectLive(({ callbacks }) => {
      callbacks.onmessage({ setupComplete: true });
    }),
    recorder: fakeRecorder,
  }, 'mem-l5-est', 'legacy');
  await session.start();
  await session.close('test-done');
  const usage = lastTurnUsage(session.getConversationId());
  assert.ok(usage, 'closing a live call must record usage even without provider metadata');
  assert.equal(usage.totals.estimated, true, 'usage without provider metadata must be labelled estimated');
  assert.ok((usage.totals.steps[0]?.note || '').includes('no usageMetadata'), 'the estimate must say why it is estimated');
});

// ---------------------------------------------------------------- summary
console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
