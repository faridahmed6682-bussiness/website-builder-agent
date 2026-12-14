// Pass 3 slice-16 (memory) audit fixes — regression checks.
// Run: npx tsx server/agent/__tests__/test-r2p3-s16-memory.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p3-s16-'));
process.chdir(tmp);
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
delete process.env.AGENT_FIRESTORE_UID;

type Doc = Record<string, unknown>;
interface Flags { factsGate: Promise<void> | null; collectionGroupCalls: number }
class FakeRef {
  constructor(private store: Map<string, Doc>, private refPath: string, private flags: Flags) {}
  collection(name: string): FakeCollection { return new FakeCollection(this.store, `${this.refPath}/${name}`, this.flags); }
  doc(id: string): FakeRef { return new FakeRef(this.store, `${this.refPath}/${id}`, this.flags); }
  async get(): Promise<{ exists: boolean; id: string; data: () => Doc | undefined }> {
    const data = this.store.get(this.refPath);
    return { exists: data !== undefined, id: this.refPath.split('/').pop() || '', data: () => data };
  }
  async set(data: Doc, opts?: { merge?: boolean }): Promise<void> {
    const prev = opts?.merge ? this.store.get(this.refPath) ?? {} : {};
    this.store.set(this.refPath, { ...prev, ...data });
  }
  async delete(): Promise<void> { this.store.delete(this.refPath); }
}
class FakeQuery {
  constructor(
    protected store: Map<string, Doc>,
    protected collPath: string,
    protected flags: Flags,
    private orderField: string | null = null,
    private orderDir: string | null = null,
    private limitN: number | null = null,
    private afterId: string | null = null,
    private whereClause: { field: string; op: string; value: unknown } | null = null,
  ) {}
  orderBy(field: string, dir?: string): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.flags, field, dir ?? null, this.limitN, this.afterId, this.whereClause);
  }
  limit(n: number): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.flags, this.orderField, this.orderDir, n, this.afterId, this.whereClause);
  }
  startAfter(doc: { id: string }): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.flags, this.orderField, this.orderDir, this.limitN, doc.id, this.whereClause);
  }
  where(field: string, op: string, value: unknown): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.flags, this.orderField, this.orderDir, this.limitN, this.afterId, { field, op, value });
  }
  private matching(): Array<{ id: string; data: () => Doc; ref: { path: string; parent: { parent: { id: string } } } }> {
    const out: Array<{ id: string; data: () => Doc; ref: { path: string; parent: { parent: { id: string } } } }> = [];
    for (const [key, value] of this.store) {
      if (!key.startsWith(`${this.collPath}/`)) continue;
      const rest = key.slice(this.collPath.length + 1);
      if (rest.includes('/')) continue;
      if (this.whereClause) {
        const v = value[this.whereClause.field];
        if (this.whereClause.op === '==' && v !== this.whereClause.value) continue;
        if (this.whereClause.op === '!=' && (v === undefined || v === this.whereClause.value)) continue;
        if (this.whereClause.op === 'in' && !(this.whereClause.value as unknown[]).includes(v)) continue;
      }
      if (this.orderField && this.orderField !== '__name__' && typeof value[this.orderField] !== 'number') continue;
      const parts = key.split('/');
      out.push({ id: rest, data: () => value, ref: { path: key, parent: { parent: { id: parts[parts.length - 3] ?? '' } } } });
    }
    if (this.orderField === '__name__') {
      out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    } else if (this.orderField) {
      const f = this.orderField;
      out.sort((a, b) => {
        const d = (a.data()[f] as number) - (b.data()[f] as number);
        return this.orderDir === 'desc' ? -d : d;
      });
    }
    return out;
  }
  count(): { get: () => Promise<{ data: () => { count: number } }> } {
    return { get: async () => ({ data: () => ({ count: this.matching().length }) }) };
  }
  async get(): Promise<{ docs: ReturnType<FakeQuery['matching']>; size: number }> {
    if (this.flags.factsGate && this.collPath.endsWith('/facts')) {
      const gate = this.flags.factsGate;
      this.flags.factsGate = null; // one-shot: only the first facts read waits
      await gate;
    }
    let docs = this.matching();
    if (this.afterId !== null) {
      const idx = docs.findIndex((d) => d.id === this.afterId);
      docs = idx >= 0 ? docs.slice(idx + 1) : [];
    }
    if (this.limitN !== null) docs = docs.slice(0, this.limitN);
    return { docs, size: docs.length };
  }
}
class FakeCollection extends FakeQuery {
  doc(id: string): FakeRef { return new FakeRef(this.store, `${this.collPath}/${id}`, this.flags); }
}
class FakeFirestore {
  readonly store = new Map<string, Doc>();
  readonly flags: Flags = { factsGate: null, collectionGroupCalls: 0 };
  collection(name: string): FakeCollection { return new FakeCollection(this.store, name, this.flags); }
  collectionGroup(_name: string): never {
    this.flags.collectionGroupCalls += 1;
    throw new Error('collectionGroup must not be used for per-uid status');
  }
}

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try { await fn(); console.log(`  ok: ${name}`); }
  catch (err) { failures.push(name); console.log(`  FAIL: ${name}: ${err instanceof Error ? err.message : String(err)}`); }
}

const memory = await import('../memory.ts');
const dm = await import('../durableMemory.ts');
const pcm = await import('../perChatMemory.ts');
const so = await import('../sessionOwnership.ts');
const { registerPairing, resetPairingRegistryForTests, setPairingRegistryMirrorForTests } = await import('../pairingRegistry.ts');

const fake = new FakeFirestore();
dm.setDurableMemoryCloudHandleForTests({ db: fake as never, uid: 'test-uid' });
resetPairingRegistryForTests();
setPairingRegistryMirrorForTests(null);
so.resetSessionOwnershipForTests();
so.setSessionOwnersMirrorForTests(null);
const OWNER_PAIRING = 'ownerpairing000000000000000001';
const FOREIGN = 'foreignpairing0000000000000002';
registerPairing(OWNER_PAIRING);
registerPairing(FOREIGN);

const chatsDir = path.join(tmp, 'data', 'chats');
fs.mkdirSync(chatsDir, { recursive: true });
function writeChatFile(fileStem: string, chat: Record<string, unknown>): void {
  fs.writeFileSync(path.join(chatsDir, `${fileStem}.json`), JSON.stringify(chat), 'utf-8');
}
function clearCloud(prefix: string): void {
  for (const k of [...fake.store.keys()]) if (k.startsWith(prefix)) fake.store.delete(k);
}

// M1 — owner-pairing first claim lands in the shared legacy pool.
await check('M1: owner-pairing claim is recorded as legacy; legacy keeps access', async () => {
  assert.equal(so.claimSession('m1-chat', OWNER_PAIRING), true);
  assert.equal(so.getSessionOwner('m1-chat'), 'legacy', 'claim not normalised to legacy pool');
  assert.equal(so.ensureSessionAccess('m1-chat', null), true, 'legacy browser locked out');
  assert.equal(so.ensureSessionAccess('m1-chat', FOREIGN), false, 'foreign pairing gained access');
  assert.ok(so.filterOwnedSessionIds(['m1-chat'], null).includes('m1-chat'), 'chat vanished from legacy list');
  // A pre-existing owner-pairing record (written before the fix) also
  // matches the legacy caller.
  assert.equal(so.ownerMatches(OWNER_PAIRING, 'legacy'), true, 'owner-pairing record does not match legacy');
  assert.equal(so.ownerMatches(FOREIGN, 'legacy'), false);
  assert.equal(so.ownerMatches(OWNER_PAIRING, FOREIGN), false);
});

// L8 — registry key separates colliding raw ids.
await check('L8: colliding raw ids get distinct owner records', async () => {
  assert.equal(so.claimSession('l8/a', FOREIGN), true);
  assert.equal(so.claimSession('l8:a', OWNER_PAIRING), true, 'colliding id denied by shared registry key');
  assert.equal(so.getSessionOwner('l8/a'), FOREIGN);
  assert.equal(so.getSessionOwner('l8:a'), 'legacy'); // owner pairing normalised (M1)
  const longA = `${'x'.repeat(85)}-aaaa`;
  const longB = `${'x'.repeat(85)}-bbbb`;
  assert.equal(so.claimSession(longA, FOREIGN), true);
  assert.equal(so.claimSession(longB, 'legacy'), true, 'shared 80-char prefix denied');
});

// M3 — trim is linear: total stringified chars stay O(chat), not O(chat^2).
await check('M3: serialiseChatWithinBudget stringifies O(n) chars for a max-size chat', async () => {
  const chat = {
    id: 'm3-chat', title: 't', createdAt: 0, updatedAt: 0,
    messages: Array.from({ length: 500 }, (_, i) => ({ role: 'user' as const, text: `${i}-${'x'.repeat(8000)}`, at: i })),
  };
  const orig = JSON.stringify;
  let totalChars = 0;
  JSON.stringify = ((v: unknown, ...rest: unknown[]) => {
    const out = (orig as (...a: unknown[]) => string)(v, ...rest);
    if (typeof out === 'string') totalChars += out.length;
    return out;
  }) as typeof JSON.stringify;
  let serialised = '';
  try {
    serialised = memory.serialiseChatWithinBudget(chat as never).serialised;
  } finally {
    JSON.stringify = orig;
  }
  assert.ok(Buffer.byteLength(serialised, 'utf-8') <= memory.CHAT_MAX_FILE_BYTES, 'over budget');
  assert.ok(totalChars < 20 * 1024 * 1024, `stringified ${totalChars} chars — quadratic trim remains`);
  // trimUserMemoryToBudget correctness on a large fact list.
  const big = `# H\n${Array.from({ length: 20000 }, (_, i) => `- fact ${i} ${'y'.repeat(40)}`).join('\n')}\n`;
  const trimmed = memory.trimUserMemoryToBudget(big);
  assert.ok(Buffer.byteLength(trimmed, 'utf-8') <= memory.USER_MEMORY_MAX_BYTES);
  assert.ok(trimmed.includes('- fact 19999'), 'newest fact dropped');
  assert.ok(!trimmed.includes('- fact 0 '), 'oldest fact kept');
});

// M6 — first cloud fact cannot bypass the prompt cap.
await check('M6: oversized newest cloud fact is capped in readUserMemory', async () => {
  clearCloud('nexus_users/test-uid/facts/');
  fake.store.set('nexus_users/test-uid/facts/huge', {
    text: `HUGEFACT ${'z'.repeat(200 * 1024)}`, createdAtMs: 1, updatedAtMs: 999999, pairing: 'legacy',
  });
  const text = await memory.readUserMemory('legacy');
  assert.ok(text.includes('HUGEFACT'), 'fact missing entirely');
  assert.ok(!text.includes('z'.repeat(9000)), 'fact injected uncapped');
});

// L2 — recent facts complete past the old scan cap + fallback pagination + count.
await check('L2: listFactsRecent reaches own facts behind 1200 newer foreign facts', async () => {
  clearCloud('nexus_users/test-uid/facts/');
  for (let i = 0; i < 1200; i++) {
    fake.store.set(`nexus_users/test-uid/facts/a-foreign-${i}`, { text: `foreign ${i}`, createdAtMs: i, updatedAtMs: 10000 + i, pairing: FOREIGN });
  }
  for (let i = 0; i < 10; i++) {
    fake.store.set(`nexus_users/test-uid/facts/z-own-${i}`, { text: `own ${i}`, createdAtMs: i, updatedAtMs: i, pairing: 'legacy' });
  }
  const recent = await dm.listFactsRecent('legacy', 10);
  assert.equal(recent.length, 10, `got ${recent.length} facts`);
  assert.ok(recent.every((f) => f.text.startsWith('own ')), 'foreign fact leaked or own missing');
});
await check('L2: missing-timestamp facts past the first 500 docs are reached', async () => {
  clearCloud('nexus_users/test-uid/facts/');
  for (let i = 0; i < 600; i++) {
    fake.store.set(`nexus_users/test-uid/facts/a-foreign-${String(i).padStart(4, '0')}`, { text: `foreign ${i}`, pairing: FOREIGN });
  }
  for (let i = 0; i < 5; i++) {
    fake.store.set(`nexus_users/test-uid/facts/z-own-${i}`, { text: `own legacy ${i}`, pairing: 'legacy' });
  }
  const recent = await dm.listFactsRecent('legacy', 10);
  assert.equal(recent.length, 5, `got ${recent.length} facts`);
});
await check('L2: status counts pre-stamp facts for the owner pool', async () => {
  clearCloud('nexus_users/test-uid/facts/');
  fake.store.set('nexus_users/test-uid/facts/pre1', { text: 'pre-stamp 1', createdAtMs: 1, updatedAtMs: 1 });
  fake.store.set('nexus_users/test-uid/facts/pre2', { text: 'pre-stamp 2', createdAtMs: 2, updatedAtMs: 2 });
  fake.store.set('nexus_users/test-uid/facts/stamped', { text: 'stamped', createdAtMs: 3, updatedAtMs: 3, pairing: 'legacy' });
  fake.store.set('nexus_users/test-uid/facts/foreign', { text: 'foreign', createdAtMs: 4, updatedAtMs: 4, pairing: FOREIGN });
  const legacy = await dm.getStatus('legacy');
  assert.equal(legacy.counts.facts, 3, `legacy fact count ${legacy.counts.facts}`);
  const foreign = await dm.getStatus(FOREIGN);
  assert.equal(foreign.counts.facts, 1, `foreign fact count ${foreign.counts.facts}`);
});
await check('L2: cloud messages missing createdAtMs past 500 are reached', async () => {
  clearCloud('nexus_users/test-uid/conversations/l2-msgs');
  for (let i = 0; i < 600; i++) {
    fake.store.set(`nexus_users/test-uid/conversations/l2-msgs/messages/m${String(i).padStart(4, '0')}`,
      { text: `msg ${i}`, role: 'USER' });
  }
  const { messages } = await dm.getCloudMessagesDetailed('l2-msgs');
  assert.equal(messages.length, 500);
  assert.ok(messages.some((m) => m.text === 'msg 599'), 'message past supplementary cap missing');
});

// M2 — syncDown fact merge cannot resurrect a fact deleted during sync.
await check('M2: fact deleted during syncDown is not resurrected', async () => {
  clearCloud('nexus_users/test-uid/facts/');
  clearCloud('nexus_users/test-uid/conversations/');
  fake.store.set('nexus_users/test-uid/facts/m2-fact', { text: 'M2 doomed fact.', createdAtMs: 1, updatedAtMs: 1, pairing: 'legacy' });
  fs.writeFileSync(path.join(tmp, 'data', 'memory.md'), '# Memory\n- M2 keep fact.\n', 'utf-8');
  let release!: () => void;
  fake.flags.factsGate = new Promise<void>((r) => { release = r; });
  const syncP = dm.syncDown('legacy');
  await new Promise((r) => setTimeout(r, 30));
  const deleteP = memory.setUserMemory('# Memory\n- M2 keep fact.\n', 'legacy');
  await new Promise((r) => setTimeout(r, 30));
  release();
  await syncP;
  await deleteP;
  const local = fs.readFileSync(path.join(tmp, 'data', 'memory.md'), 'utf-8');
  assert.ok(!local.includes('M2 doomed fact.'), 'deleted fact resurrected locally');
  assert.equal((fake.store.get('nexus_users/test-uid/facts/m2-fact') as { deleted?: boolean } | undefined)?.deleted, true, 'deleted fact must be tombstoned in cloud');
});

// L6 — out-of-order unfed turn is fed, not excluded by the stamp.
await check('L6: backdated unfed turn is included in the summary feed', async () => {
  const msgs: Array<{ role: string; text: string; at: number }> = [];
  for (let i = 0; i < 20; i++) msgs.push({ role: i % 2 ? 'model' : 'user', text: `recent ${i}`, at: 10000 + i * 100 });
  msgs.push({ role: 'user', text: 'BACKDATED TURN', at: 50 });
  for (let i = 0; i < 4; i++) msgs.push({ role: 'model', text: `tail ${i}`, at: 20000 + i * 100 });
  writeChatFile(memory.chatFileStem('l6-chat'), { id: 'l6-chat', title: 't', createdAt: 0, updatedAt: 1, messages: msgs });
  let prompt = '';
  const mem = { ...pcm.emptyMemory('l6-chat'), summary: 'old', summarizedUpToMs: 0, summarizedTurnCount: 0 };
  const refreshed = await pcm.refreshSummary(mem, 30, {
    summarizer: async (p: string) => { prompt = p; return 'new summary'; },
  });
  assert.ok(prompt.includes('BACKDATED TURN'), 'backdated turn never fed to summariser');
  assert.ok(refreshed.summarizedUpToMs >= 50, 'stamp excludes the backdated turn');
});

// L7 — stored chat.id mismatch is not trusted.
await check('L7: loadChat rejects a file whose stored id differs', async () => {
  writeChatFile(memory.chatFileStem('l7-chat'), {
    id: 'someone-else', title: 'foreign', createdAt: 0, updatedAt: 1,
    messages: [{ role: 'user', text: 'foreign turn', at: 1 }],
  });
  assert.equal(await memory.loadChat('l7-chat'), null, 'mismatched chat returned');
  await memory.saveChatTurn('l7-chat', 'my turn', 'my reply');
  const chat = await memory.loadChat('l7-chat');
  assert.ok(chat && chat.messages.some((m) => m.text === 'my turn'));
  assert.ok(!chat.messages.some((m) => m.text === 'foreign turn'), 'foreign turn merged into my chat');
});
await check('L7: syncDown local-wins merge writes under the conversation id', async () => {
  clearCloud('nexus_users/test-uid/conversations/');
  writeChatFile(memory.chatFileStem('l7:raw'), {
    id: 'l7_raw', title: 'local', createdAt: 0, updatedAt: 9000,
    messages: [{ role: 'user', text: 'local turn', at: 100 }],
  });
  fake.store.set('nexus_users/test-uid/conversations/l7:raw', { title: 'cloud', createdAtMs: 0, updatedAtMs: 1000, isScheduled: false });
  fake.store.set('nexus_users/test-uid/conversations/l7:raw/messages/c1', { text: 'cloud turn', role: 'USER', createdAtMs: 200 });
  await dm.syncDown('legacy');
  const raw = fs.readFileSync(path.join(chatsDir, `${memory.chatFileStem('l7:raw')}.json`), 'utf-8');
  const chat = JSON.parse(raw) as { id: string; messages: Array<{ text: string }> };
  assert.equal(chat.id, 'l7:raw', 'merged chat kept the sanitised id');
  assert.ok(chat.messages.some((m) => m.text === 'cloud turn'), 'cloud turn not merged into the raw-id file');
});

// L4 — clone copies the raw-id per-chat memory, verified + capped.
await check('L4: clone of a sanitised id copies its own per-chat memory', async () => {
  writeChatFile(memory.chatFileStem('l4/src'), {
    id: 'l4_src', title: 'src', createdAt: 0, updatedAt: 1,
    messages: [{ role: 'user', text: 'hi', at: 1 }],
  });
  fs.writeFileSync(path.join(chatsDir, `${memory.chatFileStem('l4/src')}.memory.json`), JSON.stringify({
    conversationId: 'l4/src', summary: `RAW SUMMARY ${'s'.repeat(9000)}`, decisions: [], workDone: [], openItems: [],
    summarizedUpToMs: 0, summarizedTurnCount: 0, updatedAtMs: 500, schemaVersion: 1, pairing: 'legacy',
  }), 'utf-8');
  fs.writeFileSync(path.join(chatsDir, 'l4_src.memory.json'), JSON.stringify({
    conversationId: 'l4_src', summary: 'COLLIDING LEGACY SUMMARY', decisions: [], workDone: [], openItems: [],
    summarizedUpToMs: 0, summarizedTurnCount: 0, updatedAtMs: 600, schemaVersion: 1, pairing: 'legacy',
  }), 'utf-8');
  const clone = await memory.cloneProject('l4/src', 'legacy');
  assert.ok(clone, 'clone failed');
  const rec = JSON.parse(fs.readFileSync(
    path.join(chatsDir, `${pcm.memoryFileStem(clone.sessionId)}.memory.json`), 'utf-8')) as { summary: string; conversationId: string };
  assert.ok(rec.summary.startsWith('RAW SUMMARY'), `clone got wrong memory: ${rec.summary.slice(0, 40)}`);
  assert.ok(rec.summary.length <= 8192, 'copied record not re-capped');
  assert.equal(rec.conversationId, clone.sessionId);
});

// L3 — per-chat status never reads other uids (no collection-group).
await check('L3: per-chat status counts own cloud records without collectionGroup', async () => {
  clearCloud('nexus_users/test-uid/conversations/');
  fake.store.set('nexus_users/test-uid/conversations/l3-cloud', { title: 'c', createdAtMs: 0, updatedAtMs: 1, isScheduled: false });
  fake.store.set('nexus_users/test-uid/conversations/l3-cloud/chatMemory/memory', {
    conversationId: 'l3-cloud', summary: 's', decisions: [], workDone: [], openItems: [],
    summarizedUpToMs: 0, summarizedTurnCount: 0, updatedAtMs: 5, schemaVersion: 1, pairing: 'legacy',
  });
  fake.store.set('nexus_users/other-uid/conversations/foreign/chatMemory/memory', {
    conversationId: 'foreign', summary: 'x', decisions: [], workDone: [], openItems: [],
    summarizedUpToMs: 0, summarizedTurnCount: 0, updatedAtMs: 5, schemaVersion: 1, pairing: 'legacy',
  });
  const before = fake.flags.collectionGroupCalls;
  const status = await pcm.getPerChatMemoryStatus('legacy');
  assert.equal(fake.flags.collectionGroupCalls, before, 'collectionGroup read used');
  assert.ok(status.counts.chatsWithMemory >= 1, 'own cloud record not counted');
});

// L5 — backup seeds project/version-only sessions; colliding chats both ride.
await check('L5: backup includes chat-less project + versions-only sessions', async () => {
  fs.mkdirSync(path.join(tmp, 'projects', 'l5-noproject-chat'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'projects', 'l5-noproject-chat', 'draft.txt'), 'draft', 'utf-8');
  fs.mkdirSync(path.join(tmp, 'data', 'versions', 'l5-versions-only', 'v1'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'data', 'versions', 'l5-versions-only', 'v1', 'index.html'), '<html>v</html>', 'utf-8');
  // Two distinct raw ids sanitising to one stored id.
  writeChatFile('l5col-aaaaaaaaaaaa', { id: 'l5col', title: 'one', createdAt: 0, updatedAt: 1, messages: [{ role: 'user', text: 'one', at: 1 }] });
  writeChatFile('l5col-bbbbbbbbbbbb', { id: 'l5col', title: 'two', createdAt: 0, updatedAt: 2, messages: [{ role: 'user', text: 'two', at: 1 }] });
  const chunks: Buffer[] = [];
  const out = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
  await memory.streamBackup(out, 'legacy');
  const zipText = Buffer.concat(chunks).toString('latin1');
  assert.ok(zipText.includes('projects/l5-noproject-chat/draft.txt'), 'chat-less project omitted');
  assert.ok(zipText.includes('versions/l5-versions-only/v1/index.html'), 'versions-only session omitted');
  assert.ok(zipText.includes('chats/l5col-aaaaaaaaaaaa.json'), 'first colliding chat omitted');
  assert.ok(zipText.includes('chats/l5col-bbbbbbbbbbbb.json'), 'second colliding chat omitted');
});

// M4 — listProjects titles from one map; status counts from filenames.
await check('M4: listProjects resolves titles; status counts local chats by filename', async () => {
  fs.mkdirSync(path.join(tmp, 'projects', 'm4-proj'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'projects', 'm4-proj', 'index.html'), '<html></html>', 'utf-8');
  writeChatFile(memory.chatFileStem('m4-proj'), { id: 'm4-proj', title: 'M4 Title', createdAt: 0, updatedAt: 5, messages: [] });
  const projects = await memory.listProjects('legacy');
  assert.equal(projects.find((p) => p.sessionId === 'm4-proj')?.title, 'M4 Title');
  dm.setDurableMemoryCloudHandleForTests(null);
  try {
    const before = (await dm.getStatus('legacy')).counts.conversations;
    fs.writeFileSync(path.join(chatsDir, `${memory.chatFileStem('m4-corrupt')}.json`), 'not json{', 'utf-8');
    const after = (await dm.getStatus('legacy')).counts.conversations;
    assert.equal(after, before + 1, 'status did not count the chat from its filename');
  } finally {
    dm.setDurableMemoryCloudHandleForTests({ db: fake as never, uid: 'test-uid' });
  }
});

// L1 — image prune never evicts another owner's images.
await check('L1: chat-image prune is per-owner', async () => {
  const setter = (memory as unknown as { setChatImagesCapsForTests?: (n: number | null) => void }).setChatImagesCapsForTests;
  assert.equal(typeof setter, 'function', 'no test cap setter');
  setter!(3);
  try {
    const imgDir = path.join(tmp, 'data', 'chat-images');
    fs.mkdirSync(imgDir, { recursive: true });
    so.claimSession('l1-legacy-sess', 'legacy');
    so.claimSession('l1-foreign-sess', FOREIGN);
    const old = new Date(Date.now() - 100000);
    for (let i = 0; i < 3; i++) {
      const f = path.join(imgDir, `l1-legacy-sess-${1000 + i}-aaa${i}.png`);
      fs.writeFileSync(f, 'png', 'utf-8');
      fs.utimesSync(f, old, old);
    }
    for (let i = 0; i < 3; i++) {
      fs.writeFileSync(path.join(imgDir, `l1-foreign-sess-${2000 + i}-bbb${i}.png`), 'png', 'utf-8');
    }
    const tiny = `data:image/png;base64,${Buffer.from('fake-png').toString('base64')}`;
    await memory.saveChatTurn('l1-foreign-sess', 'u', 'a', tiny);
    const names = fs.readdirSync(imgDir);
    assert.equal(names.filter((n) => n.startsWith('l1-legacy-sess-')).length, 3, 'legacy images evicted by foreign upload');
    assert.ok(names.filter((n) => n.startsWith('l1-foreign-sess-')).length <= 3, 'foreign images over per-owner cap');
  } finally {
    setter!(null);
  }
});

console.log(`\nr2p3-s16 memory: ${checks - failures.length}/${checks} checks passed`);
if (failures.length > 0) process.exit(1);
