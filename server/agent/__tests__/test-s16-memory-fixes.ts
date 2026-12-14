// Slice-16 (memory) audit fixes — regression checks.
//
// Run: npx tsx server/agent/__tests__/test-s16-memory-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers the slice-16 findings against an in-memory fake Firestore
// (setDurableMemoryCloudHandleForTests, no credentials, no network)
// in a fresh temp dir, so no real data/ file is ever touched:
//   F1 — listChats survives .memory.json files + shape-mismatched JSON
//   F2 — setUserMemory deletes the fact from Firestore too (deleteFact)
//   F3 — owner-pairing per-chat memory is visible to the legacy owner
//        and is not destroyed by the legacy owner's next turn
//   F4 — cloneProject keeps a full unique suffix for long source ids
//   F5 — concurrent saveChatTurn / appendUserMemory lose no writes
//   F6 — a degraded cloud reports zero counts and does not advance
//        lastSyncAtMs; failed upserts are not counted as synced
//   F7 — syncDown cannot grow the local memory file past the budget
//   F8 — mirror saves are gated until the hydrate's cloud load settles
//   L1 — streamBackup degrades (does not throw) when memory.md is over
//        the 5 MB zip-entry cap
//   L3 — refreshSummary marks only the turns actually fed
//   L4 — toPerChatMemory caps summary on read
//   L8 — recordChatTurn caps caller-supplied decision / open-item strings
//   (R2-P1-S16-M1 — isToolPathReadableByOwner hash-strip — lives in
//   test-r1-filetools-isolation.ts, which already imports server.ts;
//   this file must not import the whole server graph.)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's16-memory-fixes-'));
process.chdir(tmp);
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
delete process.env.AGENT_FIRESTORE_UID;

// ---------------------------------------------------------------------------
// In-memory fake Firestore (same chain the durable-memory modules use:
// collection().doc().collection().doc().get()/set()/delete(),
// collection().orderBy().limit().get(), query.startAfter().get()).
// Flags let a check simulate a down cloud: failGet makes every read
// throw, failSet makes every write throw.
// ---------------------------------------------------------------------------
type FakeDocSnap = { id: string; data: () => Record<string, unknown> };

interface FakeFlags {
  failGet: boolean;
  failSet: boolean;
}

class FakeRef {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly refPath: string,
    private readonly flags: FakeFlags,
  ) {}

  collection(name: string): FakeCollection {
    return new FakeCollection(this.store, `${this.refPath}/${name}`, this.flags);
  }

  doc(id: string): FakeRef {
    return new FakeRef(this.store, `${this.refPath}/${id}`, this.flags);
  }

  get(): Promise<{ exists: boolean; id: string; data: () => unknown }> {
    if (this.flags.failGet) return Promise.reject(new Error('fake Firestore read failed'));
    const data = this.store.get(this.refPath);
    const id = this.refPath.split('/').pop() || '';
    return Promise.resolve({ exists: data !== undefined, id, data: () => data });
  }

  set(data: Record<string, unknown>, opts?: { merge?: boolean }): Promise<void> {
    if (this.flags.failSet) return Promise.reject(new Error('fake Firestore write failed'));
    if (opts?.merge) {
      const prev = this.store.get(this.refPath);
      const base =
        prev && typeof prev === 'object' && !Array.isArray(prev)
          ? (prev as Record<string, unknown>)
          : {};
      this.store.set(this.refPath, { ...base, ...data });
    } else {
      this.store.set(this.refPath, { ...data });
    }
    return Promise.resolve();
  }

  delete(): Promise<void> {
    if (this.flags.failSet) return Promise.reject(new Error('fake Firestore write failed'));
    this.store.delete(this.refPath);
    return Promise.resolve();
  }
}

class FakeQuery {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly collPath: string,
    private readonly flags: FakeFlags,
    private readonly orderField: string | null = null,
    private readonly orderDir: string | null = null,
    private readonly limitN: number | null = null,
    private readonly afterId: string | null = null,
  ) {}

  orderBy(field: string, dir?: string): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.flags, field, dir ?? null, this.limitN, this.afterId);
  }

  limit(n: number): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.flags, this.orderField, this.orderDir, n, this.afterId);
  }

  startAfter(doc: FakeDocSnap): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.flags, this.orderField, this.orderDir, this.limitN, doc.id);
  }

  get(): Promise<{ docs: FakeDocSnap[]; size: number }> {
    if (this.flags.failGet) return Promise.reject(new Error('fake Firestore read failed'));
    let docs: FakeDocSnap[] = [];
    for (const [key, value] of this.store) {
      if (!key.startsWith(`${this.collPath}/`)) continue;
      const rest = key.slice(this.collPath.length + 1);
      if (rest.includes('/')) continue; // only immediate children
      const record = value as Record<string, unknown>;
      docs.push({ id: rest, data: () => record });
    }
    if (this.orderField) {
      const field = this.orderField;
      docs = [...docs].sort((a, b) => {
        const av = typeof a.data()[field] === 'number' ? (a.data()[field] as number) : 0;
        const bv = typeof b.data()[field] === 'number' ? (b.data()[field] as number) : 0;
        return this.orderDir === 'desc' ? bv - av : av - bv;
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
  constructor(
    store: Map<string, unknown>,
    collPath: string,
    private readonly flagsRef: FakeFlags,
  ) {
    super(store, collPath, flagsRef);
    this.storeRef = store;
    this.pathRef = collPath;
  }

  private readonly storeRef: Map<string, unknown>;
  private readonly pathRef: string;

  doc(id: string): FakeRef {
    return new FakeRef(this.storeRef, `${this.pathRef}/${id}`, this.flagsRef);
  }
}

class FakeFirestore {
  readonly store = new Map<string, unknown>();
  readonly flags: FakeFlags = { failGet: false, failSet: false };

  collection(name: string): FakeCollection {
    return new FakeCollection(this.store, name, this.flags);
  }

  async runTransaction<T>(fn: (tx: { get: (ref: FakeRef) => Promise<unknown>; set: (ref: FakeRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => void }) => Promise<T>): Promise<T> {
    return fn({
      get: (ref) => ref.get(),
      set: (ref, data, opts) => { void ref.set(data, opts); },
    });
  }
}

const failures: string[] = [];
let checks = 0;

async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const memory = await import('../memory.ts');
const dm = await import('../durableMemory.ts');
const pcm = await import('../perChatMemory.ts');
const handoff = await import('../handoff.ts');
const { saveGatedMirror, initDurableRegistries } = await import('../durableRegistries.ts');
const { registerPairing, resetPairingRegistryForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');
const {
  claimSession,
  getSessionOwner,
  pruneSessionOwners,
  sessionOwnerRecordCount,
  setSessionOwnersMaxRecordsForTests,
  resetSessionOwnershipForTests,
  setSessionOwnersMirrorForTests,
} = await import('../sessionOwnership.ts');

const fake = new FakeFirestore();
dm.setDurableMemoryCloudHandleForTests({ db: fake as never, uid: 'test-uid' });
resetPairingRegistryForTests();
setPairingRegistryMirrorForTests(null);
resetSessionOwnershipForTests();
setSessionOwnersMirrorForTests(null);

function chatsDir(): string {
  const dir = path.join(tmp, 'data', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeChatFile(
  id: string,
  messages: Array<{ role: 'user' | 'model'; text: string; at: number }>,
  updatedAt = 1000,
): void {
  fs.writeFileSync(
    path.join(chatsDir(), `${memory.chatFileStem(id)}.json`),
    JSON.stringify({ id, title: `Chat ${id}`, createdAt: updatedAt - 1000, updatedAt, messages }),
    'utf-8',
  );
}

function writeMemoryFile(id: string, data: Record<string, unknown>): void {
  fs.writeFileSync(
    path.join(chatsDir(), `${pcm.memoryFileStem(id)}.memory.json`),
    JSON.stringify(data),
    'utf-8',
  );
}

/** Write a chat file at the PRE-HASH legacy path (data/chats/<id>.json):
 * sessionHasStoredData only recognises the plain path, so this is how
 * a session is legacy-owned (stored data, no registry record) — the
 * F3 checks need a genuinely legacy-owned session, not a first-use
 * claim for whichever pairing touches it first. */
function writeLegacyChatFile(
  id: string,
  messages: Array<{ role: 'user' | 'model'; text: string; at: number }>,
  updatedAt = 1000,
): void {
  fs.writeFileSync(
    path.join(chatsDir(), `${id}.json`),
    JSON.stringify({ id, title: `Chat ${id}`, createdAt: updatedAt - 1000, updatedAt, messages }),
    'utf-8',
  );
}

/** Write a per-chat memory file at the pre-hash legacy path. */
function writeLegacyMemoryFile(id: string, data: Record<string, unknown>): void {
  fs.writeFileSync(path.join(chatsDir(), `${id}.memory.json`), JSON.stringify(data), 'utf-8');
}

function readMemoryFile(id: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(chatsDir(), `${pcm.memoryFileStem(id)}.memory.json`), 'utf-8'),
  ) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// F6 — degraded cloud: zero counts, no lastSyncAtMs advance.
// Runs FIRST: lastSyncAtMs is module state and never resets, so a
// successful sync anywhere above would mask the assertions below.
// ---------------------------------------------------------------------------
await checkAsync('F6: degraded reads report zero counts and do not advance lastSyncAtMs', async () => {
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'data', 'memory.md'), '- Local fact one.\n', 'utf-8');
  writeChatFile('f6-chat', [
    { role: 'user', text: 'hi', at: 1 },
    { role: 'model', text: 'hello', at: 2 },
  ], 2);
  fake.flags.failGet = true;
  assert.deepEqual(await dm.syncDown(), {
    conversations: 0,
    messages: 0,
    facts: 0,
    skipped: 0,
    messagesPreserved: 0,
    messagesDropped: 0,
  });
  assert.deepEqual(await dm.syncUp(), { conversations: 0, messages: 0, facts: 0 });
  const status = await dm.getStatus();
  assert.equal(status.mode, 'cloud');
  // The cloud being down must not look like an empty memory: the
  // local fact still counts.
  assert.equal(status.counts.facts, 1, `expected local fact count 1, got ${String(status.counts.facts)}`);
  assert.equal(status.lastSyncAtMs, null, 'a failed sync must not advance lastSyncAtMs');
  fake.flags.failGet = false;
});

await checkAsync('F6: failed upserts are not counted as synced', async () => {
  fake.flags.failSet = true;
  // Reads succeed (empty cloud), writes fail: nothing may count.
  assert.deepEqual(await dm.syncUp(), { conversations: 0, messages: 0, facts: 0 });
  assert.equal(
    (await dm.getStatus()).lastSyncAtMs,
    null,
    'a sync with failed upserts must not advance lastSyncAtMs',
  );
  // The upsert helpers report the failure instead of swallowing it.
  assert.equal(await dm.upsertFact({ id: 'x', text: 'y', createdAtMs: 1, updatedAtMs: 1 }), false);
  assert.equal(
    await dm.upsertCloudConversation({ id: 'c', title: 't', createdAtMs: 1, updatedAtMs: 1, isScheduled: false }),
    false,
  );
  assert.equal(
    await dm.upsertCloudMessage('c', { id: 'm', text: 'hi', role: 'USER', createdAtMs: 1 }),
    false,
  );
  fake.flags.failSet = false;
  // And with a working cloud the same helpers report success.
  assert.equal(await dm.upsertFact({ id: 'x', text: 'y', createdAtMs: 1, updatedAtMs: 1 }), true);
  await dm.deleteFact('x');
});

// ---------------------------------------------------------------------------
// F8 — mirror saves gated until the hydrate's cloud load settles.
// ---------------------------------------------------------------------------
await checkAsync('F8: saveGatedMirror drops saves until load settles, then passes them', async () => {
  assert.equal(saveGatedMirror(null), null, 'a null mirror stays null');
  let saved = 0;
  let loaded = 0;
  const inner = {
    load: async () => {
      loaded++;
      return { updatedAtMs: 5, data: { v: 1 } };
    },
    save: async () => {
      saved++;
    },
  };
  const gated = saveGatedMirror(inner);
  assert.ok(gated);
  await gated.save({ v: 2 }, 6);
  assert.equal(saved, 0, 'a save before the first load must be dropped, not pushed');
  assert.equal(loaded, 0, 'a save must not trigger a load');
  await gated.load();
  assert.equal(loaded, 1);
  await gated.save({ v: 2 }, 6);
  assert.equal(saved, 1, 'a save after load settled must go through');
});

await checkAsync('F8: saveGatedMirror keeps the gate closed when load throws (R2-P3-S07-H2)', async () => {
  let saved = 0;
  const inner = {
    load: async (): Promise<{ updatedAtMs: number; data: unknown } | null> => {
      throw new Error('cloud unreachable');
    },
    save: async () => {
      saved++;
    },
  };
  const gated = saveGatedMirror(inner);
  assert.ok(gated);
  await gated.load().catch(() => undefined);
  await gated.save({}, 1);
  assert.equal(saved, 0, 'a throwing load must keep the gate closed: no whole-document push over an unread cloud record');
});

// F8 wiring: a claim landing while the session-owners hydrate is still
// waiting on a hung Firestore must NOT push the stale file snapshot to
// the cloud — the newer cloud registry must survive init untouched.
await checkAsync('F8: a claim during a hung hydrate does not roll back the cloud registry', async () => {
  // A fake db whose serverState doc reads hang until released.
  const pending = new Map<string, (snap: unknown) => void>();
  const cloudStore = new Map<string, unknown>();
  const deferredDb = {
    runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
      get: async (ref: { docPath?: string }) => {
        const stored = ref.docPath ? cloudStore.get(ref.docPath) : undefined;
        if (stored) return { exists: true, data: () => stored };
        if (ref.docPath?.endsWith('/session-owners')) {
          return { exists: true, data: () => ({ updatedAtMs: Date.now() + 60_000, schemaVersion: 1, version: 0, data: { other: { owner: 'legacy', createdAt: 1 } } }) };
        }
        return { exists: false, data: () => null };
      },
      set: (ref: { set: (d: Record<string, unknown>) => Promise<void> }, data: Record<string, unknown>) => { void ref.set(data); },
    }),
    collection: (_name: string) => ({
      doc: (_uid: string) => ({
        collection: (_coll: string) => ({
          doc: (docId: string) => {
            const docPath = `nexus_users/test-uid/serverState/${docId}`;
            return {
              docPath,
              get: (): Promise<unknown> =>
                new Promise((resolve) => {
                  pending.set(docPath, resolve);
                }),
              set: (data: Record<string, unknown>): Promise<void> => {
                cloudStore.set(docPath, data);
                return Promise.resolve();
              },
            };
          },
        }),
      }),
    }),
  };
  dm.setDurableMemoryCloudHandleForTests({ db: deferredDb as never, uid: 'test-uid' });
  resetSessionOwnershipForTests();
  setSessionOwnersMirrorForTests(null);
  // init starts all four hydrates; their loads hang on the deferred db.
  const initP = initDurableRegistries();
  // A claim lands while the hydrate is still waiting: the file holds
  // it, but the gated mirror must drop the cloud save.
  claimSession('f8-session', 'pairing-x');
  assert.equal(
    cloudStore.has('nexus_users/test-uid/serverState/session-owners'),
    false,
    'no cloud write may land while the hydrate has not loaded yet',
  );
  // Pass3: mirror loads now run through the per-doc save chain, so
  // the deferred gets land a tick after init starts — wait for all
  // six registry loads to be pending before releasing them.
  for (let i = 0; i < 100 && pending.size < 6; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(pending.size, 6, 'all six registry loads must be pending');
  // Release the loads: a NEWER cloud session-owners record (so the
  // cloud wins the merge), nothing for the other three registries.
  const now = Date.now() + 60_000;
  const release = (docId: string, snap: unknown): void => {
    const resolve = pending.get(`nexus_users/test-uid/serverState/${docId}`);
    assert.ok(resolve, `expected a pending load for ${docId}`);
    resolve(snap);
  };
  release('session-owners', {
    exists: true,
    data: () => ({
      updatedAtMs: now,
      schemaVersion: 1,
      data: { other: { owner: 'legacy', createdAt: 1 } },
    }),
  });
  for (const docId of ['cookie-store-owners', 'pairings', 'live-session-owners', 'background-jobs', 'browse-jobs']) {
    release(docId, { exists: false, data: () => null });
  }
  const result = await initP;
  assert.equal(result.hydratedFromCloud, 1, 'the session-owners registry hydrates from the cloud record');
  // R2-P2-S07-H2: the merge now re-pushes the POST-MERGE state once
  // (the claim's own save was dropped by the gate; without the re-push
  // it stayed file-only and was lost at redeploy). The invariant F8
  // protects is unchanged: the write must be the merged superset —
  // the newer cloud record AND the in-window claim — never the stale
  // file snapshot alone rolling the cloud registry back.
  const written = cloudStore.get('nexus_users/test-uid/serverState/session-owners') as
    | { data?: Record<string, { owner: string }> }
    | undefined;
  assert.ok(written?.data?.other, 'the newer cloud record must survive the post-merge push (no rollback)');
  assert.equal(written?.data?.['f8-session']?.owner, 'pairing-x', 'the in-window claim must reach the cloud via the post-merge push');
  // Restore the working fake + file-only mirrors for the checks below.
  dm.setDurableMemoryCloudHandleForTests({ db: fake as never, uid: 'test-uid' });
  resetSessionOwnershipForTests();
  setSessionOwnersMirrorForTests(null);
  resetPairingRegistryForTests();
  setPairingRegistryMirrorForTests(null);
});

// ---------------------------------------------------------------------------
// L1 — streamBackup degrades when memory.md exceeds the 5 MB cap.
// ---------------------------------------------------------------------------
await checkAsync('L1: streamBackup does not throw when memory.md is over the 5 MB cap', async () => {
  const big = `# User memory\n${'- x'.padEnd(1024, 'y')}\n`.repeat(6 * 1024);
  assert.ok(Buffer.byteLength(big, 'utf-8') > 5 * 1024 * 1024, 'seed must exceed the zip-entry cap');
  fs.writeFileSync(path.join(tmp, 'data', 'memory.md'), big, 'utf-8');
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });
  await memory.streamBackup(sink);
  const out = Buffer.concat(chunks);
  assert.ok(out.length > 0, 'a backup must still be produced');
  assert.ok(out.includes('_skipped-large-files.txt'), 'the skipped list must be in the archive');
  assert.ok(!out.includes('memory.md'), 'the oversized memory.md must not be an archive entry');
  // Reset the memory file for the checks below.
  fs.writeFileSync(path.join(tmp, 'data', 'memory.md'), '# User memory\n', 'utf-8');
});

// ---------------------------------------------------------------------------
// F5 — concurrent whole-file writes lose nothing.
// ---------------------------------------------------------------------------
await checkAsync('F5: concurrent saveChatTurn calls keep every turn', async () => {
  const id = 'f5-chat';
  await Promise.all(
    Array.from({ length: 10 }, (_, i) => memory.saveChatTurn(id, `user turn ${i}`, `assistant turn ${i}`)),
  );
  const chat = await memory.loadChat(id);
  assert.ok(chat, 'expected the chat to exist');
  assert.equal(chat.messages.length, 20, `expected 20 messages, got ${String(chat.messages.length)}`);
  for (let i = 0; i < 10; i++) {
    assert.ok(
      chat.messages.some((m) => m.text === `user turn ${i}`),
      `user turn ${i} was lost`,
    );
  }
});

await checkAsync('F5: concurrent appendUserMemory calls keep every fact', async () => {
  await Promise.all(
    Array.from({ length: 10 }, (_, i) => memory.appendUserMemory(`Concurrent fact ${i}`, 'legacy')),
  );
  const text = await memory.readUserMemory('legacy');
  for (let i = 0; i < 10; i++) {
    assert.ok(text.includes(`Concurrent fact ${i}`), `fact ${i} was lost`);
  }
});

// ---------------------------------------------------------------------------
// F2 — deleting a memory fact deletes it from the cloud too.
// ---------------------------------------------------------------------------
await checkAsync('F2: setUserMemory deletes the removed fact from Firestore', async () => {
  fake.store.set('nexus_users/test-uid/facts/fact-keep', {
    text: 'Keep this fact.',
    createdAtMs: 1,
    updatedAtMs: 1,
    pairing: 'legacy',
  });
  fake.store.set('nexus_users/test-uid/facts/fact-drop', {
    text: 'Delete this fact.',
    createdAtMs: 2,
    updatedAtMs: 2,
    pairing: 'legacy',
  });
  await memory.setUserMemory('# User memory\n- Keep this fact.\n', 'legacy');
  const remaining = await dm.listFacts('legacy');
  assert.ok(
    remaining.some((f) => f.text === 'Keep this fact.'),
    'the kept fact must stay in the cloud',
  );
  assert.ok(
    !remaining.some((f) => f.text === 'Delete this fact.'),
    'the deleted fact must be gone from the cloud',
  );
  // And the next read must not resurrect it.
  const text = await memory.readUserMemory('legacy');
  assert.ok(text.includes('Keep this fact.'));
  assert.ok(!text.includes('Delete this fact.'), 'the deleted fact was resurrected on read');
  // The F5 facts were also absent from the new content, so the delete
  // path removed them from the cloud as well.
  assert.ok(
    !remaining.some((f) => f.text.startsWith('Concurrent fact')),
    'facts absent from the new content must be deleted too',
  );
});

// ---------------------------------------------------------------------------
// F1 — listChats survives per-chat memory files and bad shapes.
// ---------------------------------------------------------------------------
await checkAsync('F1: listChats lists chats even with .memory.json files present', async () => {
  writeChatFile('f1-chat', [
    { role: 'user', text: 'hello', at: 100 },
    { role: 'model', text: 'hi', at: 200 },
  ], 200);
  writeMemoryFile('f1-chat', {
    conversationId: 'f1-chat',
    summary: 'A per-chat memory record.',
    decisions: [],
    workDone: [],
    openItems: [],
    summarizedUpToMs: 0,
    summarizedTurnCount: 0,
    updatedAtMs: 300,
    schemaVersion: 1,
  });
  // A JSON file that is not a chat at all (no id / messages).
  fs.writeFileSync(path.join(chatsDir(), 'not-a-chat.json'), JSON.stringify({ foo: 1 }), 'utf-8');
  const listed = await memory.listChats();
  const hit = listed.filter((c) => c.id === 'f1-chat');
  assert.equal(hit.length, 1, `expected f1-chat listed once, got ${String(hit.length)}`);
  assert.equal(hit[0].messageCount, 2);
  assert.ok(!listed.some((c) => c.id === undefined), 'no memory file may leak into the listing');
  assert.ok(listed.length > 0, 'the listing must not come back empty');
});

// ---------------------------------------------------------------------------
// F3 — owner-pairing per-chat memory is shared with the legacy owner.
// ---------------------------------------------------------------------------
await checkAsync('F3: an owner pairing turn is visible to the legacy owner', async () => {
  registerPairing('pairing-owner');
  const id = 'f3-chat';
  // A stored chat file makes the session legacy-owned.
  writeLegacyChatFile(id, [
    { role: 'user', text: 'build the shop', at: 100 },
    { role: 'model', text: 'built', at: 200 },
  ], 200);
  const stub = (): Promise<string> => Promise.resolve('Stub summary.');
  const recorded = await pcm.recordChatTurn(
    id,
    {
      userText: 'build the shop',
      assistantText: 'built',
      toolsUsed: ['write_to_file'],
      filesChanged: ['projects/shop/index.html'],
      decisions: ['Blue theme for the shop'],
    },
    { ownerKey: 'pairing-owner', totalTurns: 1, summarizer: stub },
  );
  assert.ok(recorded, 'expected the owner-pairing turn to be recorded');
  assert.equal(recorded.decisions[0].text, 'Blue theme for the shop');
  // The record is stamped with the shared owner pool, not the writer.
  assert.equal(readMemoryFile(id).pairing, 'legacy', 'an owner pairing record must be stamped legacy');
  // The legacy browser sees it.
  const legacyView = await pcm.loadPerChatMemory(id);
  assert.ok(legacyView, 'the legacy owner must see the owner-pairing record');
  assert.equal(legacyView.decisions[0].text, 'Blue theme for the shop');
  // And the legacy owner's next turn does not destroy it.
  const second = await pcm.recordChatTurn(
    id,
    {
      userText: 'add a cart',
      assistantText: 'cart added',
      toolsUsed: ['write_to_file'],
      filesChanged: ['projects/shop/cart.html'],
      decisions: ['Cart page uses the shop theme'],
    },
    { ownerKey: 'legacy', totalTurns: 2, summarizer: stub },
  );
  assert.ok(second, 'expected the legacy turn to be recorded');
  const merged = await pcm.loadPerChatMemory(id);
  assert.ok(merged, 'expected the merged record to load');
  const texts = merged.decisions.map((d) => d.text);
  assert.ok(texts.includes('Blue theme for the shop'), 'the phone turn decision was destroyed');
  assert.ok(texts.includes('Cart page uses the shop theme'), 'the legacy turn decision is missing');
});

await checkAsync('F3: a pre-existing owner-pairing-stamped record is visible to legacy', async () => {
  const id = 'f3-legacy-read';
  writeLegacyChatFile(id, [
    { role: 'user', text: 'hi', at: 100 },
    { role: 'model', text: 'hello', at: 200 },
  ], 200);
  // A record stamped with the owner pairing id before the fix.
  writeLegacyMemoryFile(id, {
    conversationId: id,
    summary: 'Phone-recorded summary.',
    decisions: [{ text: 'Phone decision', createdAtMs: 100 }],
    workDone: [],
    openItems: [],
    summarizedUpToMs: 0,
    summarizedTurnCount: 0,
    updatedAtMs: 500,
    schemaVersion: 1,
    pairing: 'pairing-owner',
  });
  const loaded = await pcm.loadPerChatMemory(id);
  assert.ok(loaded, 'the legacy owner must see the owner-pairing-stamped record');
  assert.equal(loaded.summary, 'Phone-recorded summary.');
  // A foreign pairing still must not see it.
  registerPairing('pairing-b');
  const foreign = await pcm.loadPerChatMemory(id, 'pairing-b');
  assert.equal(foreign, null, 'a non-owner pairing must not see the owner record');
});

// ---------------------------------------------------------------------------
// F4 — cloneProject keeps a full unique suffix for long source ids.
// ---------------------------------------------------------------------------
await checkAsync('F4: clones of a long-id source get distinct ids and never touch the source', async () => {
  const sourceId = 's'.repeat(80);
  writeChatFile(sourceId, [
    { role: 'user', text: 'build it', at: 100 },
    { role: 'model', text: 'done', at: 200 },
  ], 200);
  const srcDir = path.join(tmp, 'projects', sourceId);
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'index.html'), '<h1>source</h1>', 'utf-8');
  const first = await memory.cloneProject(sourceId);
  const second = await memory.cloneProject(sourceId);
  assert.ok(first && second, 'expected both clones to be created');
  assert.notEqual(first.sessionId, sourceId, 'a clone id must differ from its source');
  assert.notEqual(second.sessionId, sourceId, 'a clone id must differ from its source');
  assert.notEqual(first.sessionId, second.sessionId, 'two clones must not collide');
  assert.ok(first.sessionId.length <= 80, `clone id exceeds 80 chars: ${String(first.sessionId.length)}`);
  assert.ok(/-copy-\d+-[a-z0-9]{8}$/.test(first.sessionId), `clone id lacks the full suffix: ${first.sessionId}`);
  assert.ok(/-copy-\d+-[a-z0-9]{8}$/.test(second.sessionId), `clone id lacks the full suffix: ${second.sessionId}`);
  // The source chat and project are untouched by their own clones.
  const sourceChat = await memory.loadChat(sourceId);
  assert.ok(sourceChat, 'expected the source chat to survive');
  assert.equal(sourceChat.title, `Chat ${sourceId}`);
  assert.equal(fs.readFileSync(path.join(srcDir, 'index.html'), 'utf-8'), '<h1>source</h1>');
  assert.equal(
    fs.readFileSync(path.join(tmp, 'projects', first.sessionId, 'index.html'), 'utf-8'),
    '<h1>source</h1>',
    'the clone must carry the project files',
  );
});

// ---------------------------------------------------------------------------
// F7 — syncDown cannot grow the local memory file past the budget.
// ---------------------------------------------------------------------------
await checkAsync('F7: syncDown trims the local memory file to the 512 KB budget', async () => {
  for (const key of [...fake.store.keys()]) {
    if (key.startsWith('nexus_users/test-uid/facts/')) fake.store.delete(key);
  }
  // 100 cloud facts of 8 KB each (800 KB) plus one 100 KB fact.
  for (let i = 0; i < 100; i++) {
    fake.store.set(`nexus_users/test-uid/facts/fact-${i}`, {
      text: `Cloud fact ${i} `.padEnd(8 * 1024, 'x'),
      createdAtMs: i + 1,
      updatedAtMs: i + 1,
      pairing: 'legacy',
    });
  }
  fake.store.set('nexus_users/test-uid/facts/fact-huge', {
    text: 'Huge cloud fact '.padEnd(100 * 1024, 'z'),
    createdAtMs: 1000,
    updatedAtMs: 1000,
    pairing: 'legacy',
  });
  fs.writeFileSync(path.join(tmp, 'data', 'memory.md'), '# User memory\n', 'utf-8');
  const result = await dm.syncDown('legacy');
  assert.ok(result.facts > 0, 'expected cloud facts to sync down');
  const size = fs.statSync(path.join(tmp, 'data', 'memory.md')).size;
  assert.ok(size <= 512 * 1024, `memory.md grew past the budget: ${String(size)} bytes`);
  const text = fs.readFileSync(path.join(tmp, 'data', 'memory.md'), 'utf-8');
  const hugeLine = text.split('\n').find((l) => l.includes('Huge cloud fact'));
  assert.ok(hugeLine, 'expected the huge fact to sync down (capped, not dropped)');
  assert.ok(hugeLine.length <= 8 * 1024 + 3, `a single fact line must be capped: ${String(hugeLine.length)}`);
});

// ---------------------------------------------------------------------------
// L3 — refreshSummary marks only the turns actually fed.
// ---------------------------------------------------------------------------
await checkAsync('L3: refreshSummary marks up to the last fed turn, not wall-clock now', async () => {
  const id = 'l3-chat';
  const messages = Array.from({ length: 25 }, (_, i) => ({
    role: (i % 2 === 0 ? 'user' : 'model') as 'user' | 'model',
    text: `turn message ${i}`,
    at: (i + 1) * 1000,
  }));
  writeChatFile(id, messages, 25000);
  const mem = pcm.emptyMemory(id);
  const stub = (): Promise<string> => Promise.resolve('Stub summary.');
  const updated = await pcm.refreshSummary(mem, 30, { summarizer: stub });
  assert.equal(updated.summary, 'Stub summary.');
  // R2-P2-S16-L4: only the FIRST 20 fresh messages are fed
  // (at 1000..20000) so the remainder pages into the next refresh;
  // the mark is the last fed message's time, not Date.now(), and
  // the older unfed turns are not marked summarised.
  assert.equal(updated.summarizedUpToMs, 20000, `expected 20000, got ${String(updated.summarizedUpToMs)}`);
  assert.equal(updated.summarizedTurnCount, 10, 'covered count = user turns up to the stamp');
  assert.ok(updated.summarizedUpToMs < Date.now() - 1000, 'the mark must not be wall-clock now');
});

// ---------------------------------------------------------------------------
// L4 — toPerChatMemory caps summary on read.
// ---------------------------------------------------------------------------
await checkAsync('L4: an oversized stored summary is capped on read', async () => {
  const id = 'l4-chat';
  writeChatFile(id, [
    { role: 'user', text: 'hi', at: 100 },
    { role: 'model', text: 'hello', at: 200 },
  ], 200);
  writeMemoryFile(id, {
    conversationId: id,
    summary: 'S'.repeat(20 * 1024),
    decisions: [],
    workDone: [],
    openItems: [],
    summarizedUpToMs: 0,
    summarizedTurnCount: 0,
    updatedAtMs: 500,
    schemaVersion: 1,
  });
  const loaded = await pcm.loadPerChatMemory(id);
  assert.ok(loaded, 'expected the record to load');
  assert.ok(loaded.summary.length <= 8 * 1024, `summary not capped on read: ${String(loaded.summary.length)}`);
});

// ---------------------------------------------------------------------------
// L8 — recordChatTurn caps caller-supplied decision / open-item strings.
// ---------------------------------------------------------------------------
await checkAsync('L8: recordChatTurn caps over-long decisions and open items', async () => {
  const recorded = await pcm.recordChatTurn(
    'l8-chat',
    {
      userText: 'decide something huge',
      assistantText: 'decided.',
      decisions: ['D'.repeat(10 * 1024)],
      openItems: ['O'.repeat(10 * 1024)],
    },
    { totalTurns: 1, summarizer: () => Promise.resolve('Stub summary.') },
  );
  assert.ok(recorded, 'expected the turn to be recorded');
  assert.equal(recorded.decisions.length, 1);
  assert.ok(recorded.decisions[0].text.length <= 500, `decision not capped: ${String(recorded.decisions[0].text.length)}`);
  assert.equal(recorded.openItems.length, 1);
  assert.ok(recorded.openItems[0].length <= 500, `open item not capped: ${String(recorded.openItems[0].length)}`);
});

// ---------------------------------------------------------------------------
// R2-P1-S16-H1 — sessionHasStoredData recognises hash-suffixed chat files.
// ---------------------------------------------------------------------------
await checkAsync('H1: a hash-only chat file makes the session legacy-owned and unclaimable', async () => {
  resetSessionOwnershipForTests();
  setSessionOwnersMirrorForTests(null);
  fs.rmSync(path.join(tmp, 'data', 'session-owners.json'), { force: true });
  resetSessionOwnershipForTests();
  // Hash-suffixed file only (what saveChatTurn writes since MEM-L2),
  // no registry record, no legacy file.
  writeChatFile('h1-chat', [
    { role: 'user', text: 'hello', at: 100 },
    { role: 'model', text: 'hi', at: 200 },
  ], 200);
  assert.equal(
    getSessionOwner('h1-chat'),
    'legacy',
    'a session with a hash-only chat file and no record must be legacy-owned, not unclaimed',
  );
  // A stranger pairing must not first-claim it.
  claimSession('h1-chat', 'pairing-stranger');
  assert.equal(getSessionOwner('h1-chat'), 'legacy', 'claimSession must refuse a session with stored data');
  assert.equal(sessionOwnerRecordCount(), 0, 'no record may be created for a legacy-owned session');
});

await checkAsync('H1: pruneSessionOwners never evicts a record whose session has hash-only data', async () => {
  resetSessionOwnershipForTests();
  setSessionOwnersMirrorForTests(null);
  fs.rmSync(path.join(tmp, 'data', 'session-owners.json'), { force: true });
  resetSessionOwnershipForTests();
  // Claim first (no data yet), then give the session a hash-only chat.
  claimSession('h1-old', 'pairing-a');
  writeChatFile('h1-old', [
    { role: 'user', text: 'old chat', at: 100 },
    { role: 'model', text: 'old reply', at: 200 },
  ], 200);
  claimSession('h1-nodata-1', 'pairing-a');
  claimSession('h1-nodata-2', 'pairing-a');
  assert.equal(sessionOwnerRecordCount(), 3);
  setSessionOwnersMaxRecordsForTests(2);
  try {
    const evicted = pruneSessionOwners();
    assert.equal(evicted, 1, 'exactly one no-data record must go at the cap');
    assert.equal(
      getSessionOwner('h1-old'),
      'pairing-a',
      'the record for the session WITH hash-only data must survive the prune',
    );
    assert.equal(sessionOwnerRecordCount(), 2);
  } finally {
    setSessionOwnersMaxRecordsForTests(null);
  }
});

// ---------------------------------------------------------------------------
// R2-P1-S16-M2 — readUserMemory caps the merged cloud facts.
// ---------------------------------------------------------------------------
await checkAsync('M2: readUserMemory merges at most the newest 200 cloud facts within 64 KB', async () => {
  for (const key of [...fake.store.keys()]) {
    if (key.startsWith('nexus_users/test-uid/facts/')) fake.store.delete(key);
  }
  // 300 cloud facts of 500 chars each: the count cap alone would allow
  // 200 (100 KB), so the 64 KB byte cap must bind too.
  for (let i = 0; i < 300; i++) {
    fake.store.set(`nexus_users/test-uid/facts/m2-${i}`, {
      text: `M2 fact ${i} `.padEnd(500, 'x'),
      createdAtMs: i + 1,
      updatedAtMs: i + 1,
      pairing: 'legacy',
    });
  }
  const text = await memory.readUserMemory('legacy');
  const merged = text.match(/M2 fact \d+/g) || [];
  assert.ok(merged.length > 0, 'some cloud facts must still merge');
  assert.ok(merged.length <= 200, `merged ${String(merged.length)} cloud facts — the count cap is 200`);
  assert.ok(
    merged.length * 503 <= 64 * 1024 + 503,
    `merged cloud text exceeds the 64 KB cap: ${String(merged.length)} facts`,
  );
  assert.ok(text.includes('M2 fact 299'), 'the newest cloud fact must merge');
  assert.ok(!text.includes('M2 fact 0'), 'the oldest cloud fact must be cut by the cap');
});

// ---------------------------------------------------------------------------
// R2-P1-S16-M3 — setUserMemory fails closed on a degraded cloud read.
// ---------------------------------------------------------------------------
await checkAsync('M3: setUserMemory does not save locally (or report success) when the cloud read is degraded', async () => {
  fake.store.set('nexus_users/test-uid/facts/m3-keep', {
    text: 'M3 keep fact.',
    createdAtMs: 1,
    updatedAtMs: 1,
    pairing: 'legacy',
  });
  fake.store.set('nexus_users/test-uid/facts/m3-drop', {
    text: 'M3 drop fact.',
    createdAtMs: 2,
    updatedAtMs: 2,
    pairing: 'legacy',
  });
  fs.writeFileSync(
    path.join(tmp, 'data', 'memory.md'),
    '# User memory\n- M3 keep fact.\n- M3 drop fact.\n',
    'utf-8',
  );
  fake.flags.failGet = true;
  let threw = false;
  try {
    await memory.setUserMemory('# User memory\n- M3 keep fact.\n', 'legacy');
  } catch {
    threw = true;
  }
  assert.equal(threw, true, 'a degraded cloud read must fail the edit, not silently succeed');
  const local = fs.readFileSync(path.join(tmp, 'data', 'memory.md'), 'utf-8');
  assert.ok(
    local.includes('M3 drop fact.'),
    'the local file must NOT be rewritten while the cloud delete cannot be verified',
  );
  fake.flags.failGet = false;
  // With a healthy cloud the same edit succeeds and the fact stays deleted.
  await memory.setUserMemory('# User memory\n- M3 keep fact.\n', 'legacy');
  assert.ok(
    !(await dm.listFacts('legacy')).some((f) => f.text === 'M3 drop fact.'),
    'the deleted fact must be gone from the cloud after a healthy edit',
  );
  const text = await memory.readUserMemory('legacy');
  assert.ok(!text.includes('M3 drop fact.'), 'the deleted fact must not come back on read');
});

// ---------------------------------------------------------------------------
// R2-P1-S16-M4 — syncDown / handoff chat writes share the per-chat lock.
// ---------------------------------------------------------------------------
await checkAsync('M4: syncDown chat writes wait for the per-session lock held by a turn', async () => {
  fake.store.set('nexus_users/test-uid/conversations/m4-chat', {
    title: 'M4 chat',
    createdAtMs: 1,
    updatedAtMs: 500,
    isScheduled: false,
  });
  fake.store.set('nexus_users/test-uid/conversations/m4-chat/messages/m1', {
    text: 'cloud hello',
    role: 'USER',
    createdAtMs: 10,
  });
  // Hold the memory.ts per-chat lock for m4-chat, then start a sync.
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const holder = memory.withMemoryWriteLock(memory.chatWriteLockKey('m4-chat'), () => gate);
  const syncP = dm.syncDown('legacy');
  let syncDone = false;
  void syncP.then(() => {
    syncDone = true;
  });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(syncDone, false, 'syncDown wrote the chat while the per-session lock was held');
  releaseGate();
  await holder;
  const res = await syncP;
  assert.equal(res.conversations, 1, 'the sync must complete once the lock is released');
  const chat = await memory.loadChat('m4-chat');
  assert.ok(chat && chat.messages.some((m) => m.text === 'cloud hello'), 'the synced messages must land');
});

await checkAsync('M4: handoff import writes wait for the per-session lock held by a turn', async () => {
  fake.store.set('nexus_users/test-uid/conversations/m4h-chat', {
    title: 'M4h chat',
    createdAtMs: 1,
    updatedAtMs: 500,
    isScheduled: false,
  });
  fake.store.set('nexus_users/test-uid/conversations/m4h-chat/messages/m1', {
    text: 'handoff hello',
    role: 'USER',
    createdAtMs: 10,
  });
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const holder = memory.withMemoryWriteLock(memory.chatWriteLockKey('m4h-chat'), () => gate);
  const importP = handoff.continueInSite('m4h-chat', undefined, 'legacy');
  let importDone = false;
  void importP.then(() => {
    importDone = true;
  });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(importDone, false, 'the handoff import wrote the chat while the per-session lock was held');
  releaseGate();
  await holder;
  const result = await importP;
  assert.equal(result.messageCount, 1, 'the import must complete once the lock is released');
  const chat = await memory.loadChat('m4h-chat');
  assert.ok(chat && chat.messages.some((m) => m.text === 'handoff hello'), 'the imported messages must land');
});

// ---------------------------------------------------------------------------
// R2-P1-S16-L1 — streamBackup includes .memory.json for owner pairings.
// ---------------------------------------------------------------------------
await checkAsync('L1: an owner pairing backup contains its per-chat .memory.json files', async () => {
  const id = 'l1b-chat';
  claimSession(id, 'pairing-b');
  writeChatFile(id, [
    { role: 'user', text: 'hi', at: 100 },
    { role: 'model', text: 'hello', at: 200 },
  ], 200);
  writeMemoryFile(id, {
    conversationId: id,
    summary: 'L1 backup memory.',
    decisions: [],
    workDone: [],
    openItems: [],
    summarizedUpToMs: 0,
    summarizedTurnCount: 0,
    updatedAtMs: 300,
    schemaVersion: 1,
  });
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });
  await memory.streamBackup(sink, 'pairing-b');
  const out = Buffer.concat(chunks);
  const memName = `${pcm.memoryFileStem(id)}.memory.json`;
  const chatName = `${memory.chatFileStem(id)}.json`;
  assert.ok(out.includes(chatName), 'the chat itself must be in the owner backup');
  assert.ok(out.includes(memName), 'the per-chat .memory.json must be in the owner backup');
});

// ---------------------------------------------------------------------------
// R2-P1-S16-L2 — getPerChatMemoryStatus counts long-id chats.
// ---------------------------------------------------------------------------
await checkAsync('L2: getPerChatMemoryStatus counts a chat whose session id is long', async () => {
  const before = (await pcm.getPerChatMemoryStatus('legacy')).counts.chatsWithMemory;
  const id = 'l'.repeat(70);
  writeMemoryFile(id, {
    conversationId: id,
    summary: 'Long id memory.',
    decisions: [],
    workDone: [],
    openItems: [],
    summarizedUpToMs: 0,
    summarizedTurnCount: 0,
    updatedAtMs: 500,
    schemaVersion: 1,
  });
  const after = (await pcm.getPerChatMemoryStatus('legacy')).counts.chatsWithMemory;
  assert.equal(after, before + 1, `expected one more chat with memory, got ${String(before)} -> ${String(after)}`);
});

// ---------------------------------------------------------------------------
// R2-P1-S16-L3 — per-string caps on the per-chat memory read/write paths.
// ---------------------------------------------------------------------------
await checkAsync('L3: oversized decision/work/open-item strings are capped on read and on cloud write', async () => {
  const id = 'l3b-chat';
  writeMemoryFile(id, {
    conversationId: id,
    summary: 'L3 memory.',
    decisions: [{ text: 'D'.repeat(5000), createdAtMs: 1 }],
    workDone: [
      {
        text: 'W'.repeat(5000),
        filesChanged: ['f'.repeat(5000)],
        outcome: 'O'.repeat(5000),
        createdAtMs: 1,
      },
    ],
    openItems: ['I'.repeat(5000)],
    summarizedUpToMs: 0,
    summarizedTurnCount: 0,
    updatedAtMs: 500,
    schemaVersion: 1,
  });
  const loaded = await pcm.loadPerChatMemory(id);
  assert.ok(loaded, 'expected the record to load');
  assert.ok(loaded.decisions[0].text.length <= 500, `decision not capped on read: ${String(loaded.decisions[0].text.length)}`);
  assert.ok(loaded.workDone[0].text.length <= 500, `work text not capped on read: ${String(loaded.workDone[0].text.length)}`);
  assert.ok(
    (loaded.workDone[0].outcome || '').length <= 500,
    `outcome not capped on read: ${String((loaded.workDone[0].outcome || '').length)}`,
  );
  assert.ok(
    (loaded.workDone[0].filesChanged || [''])[0].length <= 500,
    'filesChanged entry not capped on read',
  );
  assert.ok(loaded.openItems[0].length <= 500, `open item not capped on read: ${String(loaded.openItems[0].length)}`);
  // And a turn recorded over that record must not push the oversized
  // strings to the cloud uncapped either.
  const stub = (): Promise<string> => Promise.resolve('Stub summary.');
  const recorded = await pcm.recordChatTurn(
    id,
    {
      userText: 'more work',
      assistantText: 'done.',
      toolsUsed: ['write_to_file'],
      decisions: ['N'.repeat(5000)],
    },
    { totalTurns: 1, summarizer: stub },
  );
  assert.ok(recorded, 'expected the turn to be recorded');
  const cloudDoc = fake.store.get(
    'nexus_users/test-uid/conversations/l3b-chat/chatMemory/memory',
  ) as { decisions?: Array<{ text: string }>; workDone?: Array<{ text: string }> } | undefined;
  assert.ok(cloudDoc, 'expected the per-chat memory to be written to the cloud');
  for (const d of cloudDoc.decisions || []) {
    assert.ok(d.text.length <= 500, `decision not capped on cloud write: ${String(d.text.length)}`);
  }
  for (const w of cloudDoc.workDone || []) {
    assert.ok(w.text.length <= 500, `work text not capped on cloud write: ${String(w.text.length)}`);
  }
});

// ---------------------------------------------------------------------------
// R2-P1-S16-L5 — the 500-conversation cap no longer truncates sync/status.
// ---------------------------------------------------------------------------
await checkAsync('L5: listCloudConversationsDetailed pages past 500 and getStatus reports the true count', async () => {
  for (let i = 0; i < 600; i++) {
    fake.store.set(`nexus_users/test-uid/conversations/l5-${i}`, {
      title: `Conv ${i}`,
      createdAtMs: i + 1,
      updatedAtMs: i + 1,
      isScheduled: false,
    });
  }
  const { conversations } = await dm.listCloudConversationsDetailed();
  assert.ok(
    conversations.length >= 600,
    `expected all 600 cloud conversations, got ${String(conversations.length)}`,
  );
  const status = await dm.getStatus('legacy');
  assert.ok(
    status.counts.conversations >= 600,
    `status reported ${String(status.counts.conversations)} conversations, expected at least 600`,
  );
});

// ---------------------------------------------------------------------------
// R2-P1-S16-L6 — loadChat finds a chat filed under the raw id.
// ---------------------------------------------------------------------------
await checkAsync('L6: loadChat with the sanitised id finds a chat filed under the raw id', async () => {
  await memory.saveChatTurn('a/b', 'hello raw', 'hi raw');
  const loaded = await memory.loadChat('a_b');
  assert.ok(loaded, 'loadChat(sanitised) must find a chat filed under the raw id');
  assert.equal(loaded.messages.length, 2, `expected 2 messages, got ${String(loaded.messages.length)}`);
  assert.equal(loaded.messages[0].text, 'hello raw');
  const clone = await memory.cloneProject('a_b');
  assert.ok(clone, 'cloneProject must find the chat filed under the raw id');
  assert.ok(clone.sessionId.startsWith('a_b-copy-'), `unexpected clone id: ${clone.sessionId}`);
  const cloneChat = await memory.loadChat(clone.sessionId);
  assert.ok(cloneChat, 'expected the cloned chat to load');
  assert.equal(cloneChat.messages.length, 2);
});

console.log(`\ns16 memory fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('failures:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
