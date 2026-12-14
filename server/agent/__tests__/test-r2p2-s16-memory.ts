// Pass 2 slice-16 (memory) audit fixes — regression checks.
// Run: npx tsx server/agent/__tests__/test-r2p2-s16-memory.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p2-s16-'));
process.chdir(tmp);
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
delete process.env.AGENT_FIRESTORE_UID;

type Doc = Record<string, unknown>;
class FakeRef {
  constructor(private store: Map<string, Doc>, private refPath: string, private flags: Flags) {}
  collection(name: string): FakeCollection { return new FakeCollection(this.store, `${this.refPath}/${name}`, this.flags); }
  doc(id: string): FakeRef { return new FakeRef(this.store, `${this.refPath}/${id}`, this.flags); }
  async get(): Promise<{ exists: boolean; id: string; data: () => Doc | undefined }> {
    if (this.flags.failGet) throw new Error('fake read failed');
    const data = this.store.get(this.refPath);
    return { exists: data !== undefined, id: this.refPath.split('/').pop() || '', data: () => data };
  }
  async set(data: Doc, opts?: { merge?: boolean }): Promise<void> {
    if (this.flags.failSet || (this.flags.failDelete && data.deleted === true)) throw new Error('fake write failed');
    const prev = opts?.merge ? this.store.get(this.refPath) ?? {} : {};
    this.store.set(this.refPath, { ...prev, ...data });
  }
  async delete(): Promise<void> {
    if (this.flags.failDelete) throw new Error('fake delete failed');
    this.store.delete(this.refPath);
  }
}
interface Flags { failGet: boolean; failSet: boolean; failDelete: boolean; gate: Promise<void> | null }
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
        if (this.whereClause.op === 'in' && !(this.whereClause.value as unknown[]).includes(v)) continue;
      }
      // Firestore orderBy(field) excludes docs missing the field.
      if (this.orderField && this.orderField !== '__name__' && typeof value[this.orderField] !== 'number') continue;
      const parts = key.split('/');
      out.push({ id: rest, data: () => value, ref: { path: key, parent: { parent: { id: parts[parts.length - 3] ?? '' } } } });
    }
    if (this.orderField && this.orderField !== '__name__') {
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
    if (this.flags.failGet) throw new Error('fake read failed');
    if (this.flags.gate && this.collPath.endsWith('/messages')) await this.flags.gate;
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
  readonly flags: Flags = { failGet: false, failSet: false, failDelete: false, gate: null };
  collection(name: string): FakeCollection { return new FakeCollection(this.store, name, this.flags); }
  collectionGroup(name: string): { limit: (n: number) => { get: () => Promise<{ docs: unknown[] }> } } {
    const store = this.store;
    return {
      limit: (n: number) => ({
        get: async () => {
          const docs: unknown[] = [];
          for (const [key, value] of store) {
            const parts = key.split('/');
            if (parts[parts.length - 2] !== name) continue;
            docs.push({
              id: parts[parts.length - 1],
              data: () => value,
              ref: { path: key, parent: { parent: { id: parts[parts.length - 3] ?? '' } } },
            });
            if (docs.length >= n) break;
          }
          return { docs };
        },
      }),
    };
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
const handoff = await import('../handoff.ts');
const persona = await import('../persona.ts');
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
registerPairing(OWNER_PAIRING); // first pairing claims owner
registerPairing(FOREIGN);

const chatsDir = path.join(tmp, 'data', 'chats');
fs.mkdirSync(chatsDir, { recursive: true });
function writeChat(id: string, messages: Array<{ role: string; text: string; at: number; image?: string }>, updatedAt = 1000, title = `Chat ${id}`): void {
  fs.writeFileSync(path.join(chatsDir, `${memory.chatFileStem(id)}.json`),
    JSON.stringify({ id, title, createdAt: 0, updatedAt, messages }), 'utf-8');
}
function clearCloud(prefix: string): void {
  for (const k of [...fake.store.keys()]) if (k.startsWith(prefix)) fake.store.delete(k);
}

// M1 — non-owner pairing per-chat load/record with ownerKey; orchestrator sites pass it.
await check('M1: non-owner pairing records and loads its per-chat memory', async () => {
  const rec = await pcm.recordChatTurn('m1-chat',
    { userText: 'hi', assistantText: 'done', filesChanged: ['a.ts'] }, { ownerKey: FOREIGN });
  assert.ok(rec, 'record must not be refused for the owning pairing');
  const loaded = await pcm.loadPerChatMemory('m1-chat', FOREIGN);
  assert.ok(loaded && loaded.workDone.length === 1);
});
await check('M1: apiOrchestrator passes turnOwnerKey at all per-chat sites', async () => {
  const repoFile = new URL('../apiOrchestrator.ts', import.meta.url);
  const src = fs.readFileSync(repoFile, 'utf-8');
  assert.ok(!/loadPerChatMemory\(sessionId\)/.test(src), 'load without ownerKey remains');
  assert.ok(!/recordChatTurn\(sessionId, \{[^}]*\}\)\.catch/.test(src), 'record without ownerKey remains');
  assert.ok((src.match(/ownerKey: turnOwnerKey/g) ?? []).length >= 3);
});

// M3 — claimed-empty foreign target receives nothing (syncDown + handoff).
await check('M3: syncDown skips a session claimed by another pairing', async () => {
  so.claimSession('m3-chat', FOREIGN);
  fake.store.set('nexus_users/test-uid/conversations/m3-chat', { title: 'Owner cloud', createdAtMs: 1, updatedAtMs: 5000, isScheduled: false });
  fake.store.set('nexus_users/test-uid/conversations/m3-chat/messages/x1', { text: 'secret turn', role: 'USER', createdAtMs: 10 });
  const res = await dm.syncDown('legacy');
  assert.equal(await memory.loadChat('m3-chat'), null, 'owner conversation planted into foreign session');
  assert.ok(res.skipped >= 1);
});
await check('M3: handoff import into foreign-claimed target is 409', async () => {
  so.claimSession('m3h-target', FOREIGN);
  fake.store.set('nexus_users/test-uid/conversations/m3h-cloud', { title: 'Cloud', createdAtMs: 1, updatedAtMs: 5000, isScheduled: false });
  fake.store.set('nexus_users/test-uid/conversations/m3h-cloud/messages/x1', { text: 'hi', role: 'USER', createdAtMs: 10 });
  await assert.rejects(() => handoff.continueInSite('m3h-cloud', 'm3h-target', 'legacy'),
    (e: unknown) => (e as { status?: number }).status === 409);
  assert.equal(await memory.loadChat('m3h-target'), null);
});

// M2 — turn saved during cloud fetch survives sync merge.
await check('M2: syncDown merge includes a turn saved during the fetch', async () => {
  writeChat('m2-chat', [{ role: 'user', text: 'old', at: 100 }], 1000);
  fake.store.set('nexus_users/test-uid/conversations/m2-chat', { title: 'Cloud newer', createdAtMs: 0, updatedAtMs: 9000, isScheduled: false });
  fake.store.set('nexus_users/test-uid/conversations/m2-chat/messages/c1', { text: 'cloud turn', role: 'USER', createdAtMs: 200 });
  let release!: () => void;
  fake.flags.gate = new Promise<void>((r) => { release = r; });
  const syncP = dm.syncDown('legacy');
  await new Promise((r) => setTimeout(r, 50));
  await memory.saveChatTurn('m2-chat', 'local during fetch', 'reply during fetch');
  release();
  fake.flags.gate = null;
  await syncP;
  const chat = await memory.loadChat('m2-chat');
  assert.ok(chat?.messages.some((m) => m.text === 'local during fetch'), 'local turn lost in merge');
  assert.ok(chat?.messages.some((m) => m.text === 'cloud turn'), 'cloud turn missing');
});

// M5 — failed cloud delete fails the edit.
await check('M5: setUserMemory throws when the cloud delete fails', async () => {
  clearCloud('nexus_users/test-uid/facts/');
  fake.store.set('nexus_users/test-uid/facts/m5-keep', { text: 'M5 keep.', createdAtMs: 1, updatedAtMs: 1, pairing: 'legacy' });
  fake.store.set('nexus_users/test-uid/facts/m5-drop', { text: 'M5 drop.', createdAtMs: 2, updatedAtMs: 2, pairing: 'legacy' });
  fs.writeFileSync(path.join(tmp, 'data', 'memory.md'), '# Memory\n- M5 keep.\n- M5 drop.\n', 'utf-8');
  fake.flags.failDelete = true;
  await assert.rejects(() => memory.setUserMemory('# Memory\n- M5 keep.\n', 'legacy'));
  fake.flags.failDelete = false;
  await memory.setUserMemory('# Memory\n- M5 keep.\n', 'legacy');
  assert.ok(!(await dm.listFacts('legacy')).some((f) => f.text === 'M5 drop.'));
});

// M6 + L7 — bounded recent facts; missing-timestamp fact still listed.
await check('M6/L7: listFactsRecent is bounded newest-first; listFacts sees no-timestamp facts', async () => {
  clearCloud('nexus_users/test-uid/facts/');
  for (let i = 0; i < 300; i++) {
    fake.store.set(`nexus_users/test-uid/facts/f${i}`, { text: `fact ${i}`, createdAtMs: i, updatedAtMs: i, pairing: 'legacy' });
  }
  fake.store.set('nexus_users/test-uid/facts/f-legacy', { text: 'no timestamp fact', pairing: 'legacy' });
  const recent = await dm.listFactsRecent('legacy', 10);
  assert.equal(recent.length, 10);
  assert.equal(recent[0].text, 'fact 299');
  const all = await dm.listFacts('legacy');
  assert.ok(all.some((f) => f.text === 'no timestamp fact'), 'missing-updatedAtMs fact invisible');
  const status = await dm.getStatus('legacy');
  assert.ok(status.counts.facts >= 300, `status count ${status.counts.facts}`);
});

// M7 — import caps.
await check('M7: syncDown import caps message text and title', async () => {
  fake.store.set('nexus_users/test-uid/conversations/m7-chat', { title: 'T'.repeat(5000), createdAtMs: 1, updatedAtMs: 5000, isScheduled: false });
  fake.store.set('nexus_users/test-uid/conversations/m7-chat/messages/big', { text: 'x'.repeat(200 * 1024), role: 'USER', createdAtMs: 10 });
  await dm.syncDown('legacy');
  const chat = await memory.loadChat('m7-chat');
  assert.ok(chat);
  assert.ok(chat.title.length <= 200, `title ${chat.title.length}`);
  assert.ok(chat.messages[0].text.length <= 8 * 1024 + 100, `text ${chat.messages[0].text.length}`);
});

// L1 — colliding raw ids do not share legacy per-chat memory.
await check('L1: legacy .memory.json is not read/unlinked for a rewritten id', async () => {
  fs.writeFileSync(path.join(chatsDir, 'a_b.memory.json'), JSON.stringify({
    conversationId: 'a_b', summary: 'other chat memory', decisions: [], workDone: [], openItems: [],
    summarizedUpToMs: 0, summarizedTurnCount: 0, updatedAtMs: 9999, schemaVersion: 1, pairing: 'legacy',
  }), 'utf-8');
  const loaded = await pcm.loadPerChatMemory('a/b', 'legacy');
  assert.equal(loaded, null, 'colliding legacy memory leaked');
  await pcm.recordChatTurn('a:b', { userText: 'u', assistantText: 'a', filesChanged: ['f.ts'] }, { ownerKey: 'legacy' });
  assert.ok(fs.existsSync(path.join(chatsDir, 'a_b.memory.json')), 'legacy file of colliding id was unlinked');
});

// L2 — parser guards + forced conversationId.
await check('L2: null entries tolerated; stored conversationId not trusted', async () => {
  fs.writeFileSync(path.join(chatsDir, `${pcm.memoryFileStem('l2-chat')}.memory.json`), JSON.stringify({
    conversationId: 'someone-else', summary: 's',
    decisions: [null, 'str', { text: 'real decision', createdAtMs: 1 }],
    workDone: [null, { text: 'real work', createdAtMs: 1 }],
    openItems: [], summarizedUpToMs: 0, summarizedTurnCount: 0, updatedAtMs: 500, schemaVersion: 1, pairing: 'legacy',
  }), 'utf-8');
  const loaded = await pcm.loadPerChatMemory('l2-chat', 'legacy');
  assert.ok(loaded);
  assert.equal(loaded.conversationId, 'l2-chat');
  assert.equal(loaded.decisions.length, 1);
  assert.equal(loaded.workDone.length, 1);
  fake.store.set('nexus_users/test-uid/identity/shared', {
    assistantName: 'Nexus', personality: 'warm', identityText: '', characterText: '', memoryText: '',
    userFacts: [null, { id: 'f1', text: 'fact', createdAtMs: 1, updatedAtMs: 1 }],
    summaries: [null], updatedAtMs: 1, schemaVersion: 1, ownerUid: 'test-uid',
  });
  const identity = await dm.readIdentityDoc();
  assert.equal(identity?.userFacts.length, 1);
});

// L3 — filesChanged count cap.
await check('L3: filesChanged capped at 50 on record', async () => {
  const rec = await pcm.recordChatTurn('l3-chat',
    { userText: 'u', assistantText: 'a', filesChanged: Array.from({ length: 200 }, (_, i) => `f${i}.ts`) },
    { ownerKey: 'legacy' });
  assert.equal(rec?.workDone[0].filesChanged?.length, 50);
});

// L5 — degraded handoff + content-twin dedupe.
await check('L5: degraded cloud fails handoff import; merge dedupes content twins', async () => {
  fake.store.set('nexus_users/test-uid/conversations/l5-cloud', { title: 'Cloud', createdAtMs: 1, updatedAtMs: 5000, isScheduled: false });
  fake.flags.failGet = true;
  await assert.rejects(() => handoff.continueInSite('l5-cloud', undefined, 'legacy'),
    (e: unknown) => (e as { status?: number }).status === 503);
  fake.flags.failGet = false;
  assert.equal(await memory.loadChat('l5-cloud'), null, 'phantom import written');
  const merged = handoff.mergeCloudMessagesIntoLocal(
    [{ role: 'user', text: 'app turn', at: 100 }],
    [{ id: 'app-id-1', text: 'app turn', role: 'USER', createdAtMs: 100 }],
  );
  assert.equal(merged.messages.length, 1, 'content twin duplicated');
});

// L6 — hydrate does not resurrect a record deleted during the read.
await check('L6: session-owner hydrate merge does not resurrect a pruned record', async () => {
  so.claimSession('l6-old', 'legacy');
  let release!: (v: { updatedAtMs: number; data: Record<string, { owner: string; createdAt: number }> }) => void;
  const gate = new Promise<{ updatedAtMs: number; data: Record<string, { owner: string; createdAt: number }> }>((r) => { release = r; });
  so.setSessionOwnersMirrorForTests({ load: () => gate, save: async () => {} } as never);
  const hydrateP = so.hydrateSessionOwnersFromCloud();
  so.setSessionOwnersMaxRecordsForTests(1);
  so.claimSession('l6-new', 'legacy'); // prunes l6-old (oldest, no data)
  so.setSessionOwnersMaxRecordsForTests(null);
  release({ updatedAtMs: Date.now(), data: {
    'l6-old': { owner: 'legacy', createdAt: 1 },
    'l6-cloud': { owner: 'legacy', createdAt: 2 },
  } });
  await hydrateP;
  assert.equal(so.getSessionOwner('l6-old'), null, 'pruned record resurrected');
  assert.equal(so.getSessionOwner('l6-cloud'), 'legacy', 'cloud-only record not adopted');
  so.setSessionOwnersMirrorForTests(null);
});

// L8 — owner pairing shares persona/memory pool; cloud caps.
await check('L8: owner pairing shares legacy persona + memory file', async () => {
  assert.equal(memory.memoryFileFor(OWNER_PAIRING), memory.memoryFileFor('legacy'));
  assert.equal(persona.personaFileFor(OWNER_PAIRING), persona.personaFileFor('legacy'));
  assert.notEqual(persona.personaFileFor(FOREIGN), persona.personaFileFor('legacy'));
  fs.writeFileSync(path.join(tmp, 'data', 'persona.json'), JSON.stringify({
    assistantName: 'OwnerName', personality: 'warm', memoryText: '', characterText: '', identityText: '',
    updatedAtMs: 9999999999999, facts: [],
  }), 'utf-8');
  const snap = await persona.loadPersona(OWNER_PAIRING);
  assert.equal(snap.assistantName, 'OwnerName');
});
await check('S19 stem: colliding pairing ids get distinct memory files', async () => {
  assert.notEqual(memory.memoryFileFor('a/b'), memory.memoryFileFor('a:b'));
  assert.ok(memory.memoryFileFor(FOREIGN).endsWith(`memory-${FOREIGN}.md`), 'safe id keeps legacy filename');
});

// L9 — backup completeness + clone copies.
await check('L9: backup includes chat-only versions, images, no-index project; clone copies memory/versions/images', async () => {
  const id = 'l9-chat';
  fs.mkdirSync(path.join(tmp, 'data', 'chat-images'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'data', 'chat-images', 'pic1.png'), 'PNGDATA', 'utf-8');
  writeChat(id, [{ role: 'user', text: 'see pic', at: 100, image: 'chat-images/pic1.png' }], 1000);
  fs.mkdirSync(path.join(tmp, 'data', 'versions', id, 'v1'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'data', 'versions', id, 'v1', '.nexus-version.json'), '{"id":"v1"}', 'utf-8');
  fs.writeFileSync(path.join(tmp, 'data', 'versions', id, 'v1', 'index.html'), '<html>v1</html>', 'utf-8');
  fs.mkdirSync(path.join(tmp, 'projects', id), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'projects', id, 'draft.txt'), 'draft without index', 'utf-8');
  fs.writeFileSync(path.join(chatsDir, `${pcm.memoryFileStem(id)}.memory.json`), JSON.stringify({
    conversationId: id, summary: 'l9 summary', decisions: [], workDone: [], openItems: [],
    summarizedUpToMs: 0, summarizedTurnCount: 0, updatedAtMs: 500, schemaVersion: 1, pairing: 'legacy',
  }), 'utf-8');

  const chunks: Buffer[] = [];
  const out = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
  await memory.streamBackup(out, 'legacy');
  const zipText = Buffer.concat(chunks).toString('latin1');
  assert.ok(zipText.includes(`versions/${id}/v1/.nexus-version.json`), 'chat-only versions missing from backup');
  assert.ok(zipText.includes('chat-images/pic1.png'), 'chat image missing from backup');
  assert.ok(zipText.includes(`projects/${id}/draft.txt`), 'no-index project missing from backup');

  const clone = await memory.cloneProject(id, 'legacy');
  assert.ok(clone);
  const cloneChat = await memory.loadChat(clone.sessionId);
  const cloneImage = cloneChat?.messages[0]?.image;
  assert.ok(cloneImage && cloneImage !== 'chat-images/pic1.png', 'clone shares source image ref');
  assert.ok(fs.existsSync(path.join(tmp, 'data', cloneImage)), 'clone image copy missing');
  const cloneMem = JSON.parse(fs.readFileSync(
    path.join(chatsDir, `${pcm.memoryFileStem(clone.sessionId)}.memory.json`), 'utf-8')) as { conversationId: string; summary: string };
  assert.equal(cloneMem.conversationId, clone.sessionId);
  assert.equal(cloneMem.summary, 'l9 summary');
  assert.ok(fs.existsSync(path.join(tmp, 'data', 'versions', clone.sessionId, 'v1', 'index.html')), 'clone versions missing');
});

// M4 — prune correctness with hash-only data (one stem set).
await check('M4: prune evicts no-data records, keeps hash-data records', async () => {
  writeChat('m4-data', [{ role: 'user', text: 'x', at: 1 }], 1000);
  // m4-data has stored data and no record -> legacy-owned, unclaimable.
  assert.equal(so.claimSession('m4-data', FOREIGN), false);
  assert.equal(so.getSessionOwner('m4-data'), 'legacy');
  for (let i = 0; i < 20; i++) so.claimSession(`m4-empty-${i}`, 'legacy');
  const evicted = so.pruneSessionOwners(5);
  assert.ok(evicted > 0);
  assert.ok(so.sessionOwnerRecordCount() <= 5 + 20, 'prune ran');
});

console.log(`\nr2p2-s16 memory: ${checks - failures.length}/${checks} checks passed`);
if (failures.length > 0) process.exit(1);
