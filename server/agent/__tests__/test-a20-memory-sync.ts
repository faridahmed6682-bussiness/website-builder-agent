// MEMORY-SYNC audit fixes (Phase 2, cluster MEMORY-SYNC) — H36, H37,
// L93, L95, L97, M82.
//
// Run: npx tsx server/agent/__tests__/test-a20-memory-sync.ts
// Exit 0 on pass, non-zero on failure.
//
// The cloud is an in-memory fake Firestore injected via
// setDurableMemoryCloudHandleForTests (no credentials, no network).
// The working directory is a fresh temp dir, so no real data/ file is
// ever touched: local chats / memory.md / session-owners all live
// under the temp dir.
//
// Covers:
//   H36 — syncUp as the owner uploads ONLY the owner's chats; a second
//         pairing's chat never reaches the cloud (negative control).
//   H37 — syncDown merges local + cloud messages by id (union, sorted,
//         500 cap) instead of wholesale replace; local-only turns are
//         preserved and counted; the cap drops the oldest and counts it.
//   L93 — listFacts paginates past 500 (1200 seeded facts all return).
//   L95 — syncUp does not re-upsert unchanged facts when memory.md is
//         rewritten (no mtime-driven updatedAtMs churn).
//   L97 — syncDown claims an imported conversation for the caller, and
//         skips (never overwrites) a cloud row colliding with a second
//         pairing's local session.
//   M82 — continueInSite merges local-only turns when the cloud is
//         newer instead of overwriting them.
//   R1 H3 — listFacts uses ownerMatches: legacy facts are visible to
//         a re-paired owner pairing; syncUp stamps pairing: owner and
//         never re-pushes facts it can already see; a one-off
//         migration re-homes pairing-stamped owner facts to legacy.
//   R1 L2 — getStatus counts legacy-owned chats for a re-paired owner
//         pairing (ownerMatches, like syncUp).
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'a20-memory-sync-'));
process.chdir(tmp);
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
delete process.env.AGENT_FIRESTORE_UID;

// ---------------------------------------------------------------------------
// In-memory fake Firestore (only the chain durableMemory / handoff use:
// collection().doc().collection().doc().get()/set(), collection().get(),
// collection().orderBy().limit().get(), query.startAfter().get()).
// ---------------------------------------------------------------------------
type FakeDocSnap = { id: string; data: () => Record<string, unknown> };

class FakeRef {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly refPath: string,
  ) {}

  collection(name: string): FakeCollection {
    return new FakeCollection(this.store, `${this.refPath}/${name}`);
  }

  doc(id: string): FakeRef {
    return new FakeRef(this.store, `${this.refPath}/${id}`);
  }

  get(): Promise<{ exists: boolean; id: string; data: () => unknown }> {
    const data = this.store.get(this.refPath);
    const id = this.refPath.split('/').pop() || '';
    return Promise.resolve({ exists: data !== undefined, id, data: () => data });
  }

  set(data: Record<string, unknown>, opts?: { merge?: boolean }): Promise<void> {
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
}

class FakeQuery {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly collPath: string,
    private readonly orderField: string | null = null,
    private readonly limitN: number | null = null,
    private readonly afterId: string | null = null,
  ) {}

  orderBy(field: string): FakeQuery {
    return new FakeQuery(this.store, this.collPath, field, this.limitN, this.afterId);
  }

  limit(n: number): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.orderField, n, this.afterId);
  }

  startAfter(doc: FakeDocSnap): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.orderField, this.limitN, doc.id);
  }

  get(): Promise<{ docs: FakeDocSnap[]; size: number }> {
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
        return av - bv;
      });
    }
    if (this.afterId !== null) {
      const idx = docs.findIndex((d) => d.id === this.afterId);
      docs = idx >= 0 ? docs.slice(idx + 1) : [];
    }
    if (this.limitN !== null) docs = docs.slice(0, this.limitN);
    // R2 L2-R: a real Firestore QuerySnapshot carries .size — getStatus
    // counts cloud conversations from it, so the fake must too.
    return Promise.resolve({ docs, size: docs.length });
  }
}

class FakeCollection extends FakeQuery {
  constructor(
    store: Map<string, unknown>,
    collPath: string,
  ) {
    super(store, collPath);
    this.storeRef = store;
    this.pathRef = collPath;
  }

  private readonly storeRef: Map<string, unknown>;
  private readonly pathRef: string;

  doc(id: string): FakeRef {
    return new FakeRef(this.storeRef, `${this.pathRef}/${id}`);
  }
}

class FakeFirestore {
  readonly store = new Map<string, unknown>();

  collection(name: string): FakeCollection {
    return new FakeCollection(this.store, name);
  }
}

// FNV-1a 32-bit hash (same formula as durableMemory.hashText) — used to
// compute the derived cloud id of a local message in the test, so an
// overlapping local/cloud message can be seeded.
function hashText(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function derivedCloudId(role: 'user' | 'model', text: string, at: number): string {
  return `site-${String(at)}-${hashText(`${role}\n${text}`)}`;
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
    console.log(`  FAIL: ${name}`);
  }
}

const dm = await import('../durableMemory.ts');
const { claimSession, getSessionOwner } = await import('../sessionOwnership.ts');
const { registerPairing, resetPairingRegistryForTests, setPairingRegistryMirrorForTests } = await import('../pairingRegistry.ts');
const handoff = await import('../handoff.ts');

const fake = new FakeFirestore();
dm.setDurableMemoryCloudHandleForTests({ db: fake as never, uid: 'test-uid' });

function chatsDir(): string {
  const dir = path.join(tmp, 'data', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeLocalChat(
  id: string,
  updatedAt: number,
  messages: Array<{ role: 'user' | 'model'; text: string; at: number }>,
): void {
  // MEM-L2: chat files are hash-suffixed now — seed through the
  // module's stem so the file lands where the module reads it.
  fs.writeFileSync(
    path.join(chatsDir(), `${dm.localChatFileStem(id)}.json`),
    JSON.stringify({ id, title: `Chat ${id}`, createdAt: updatedAt - 1000, updatedAt, messages }),
    'utf-8',
  );
}

function readLocalChat(id: string): { updatedAt: number; messages: Array<{ role: string; text: string; at: number }> } {
  return JSON.parse(fs.readFileSync(path.join(chatsDir(), `${dm.localChatFileStem(id)}.json`), 'utf-8')) as {
    updatedAt: number;
    messages: Array<{ role: string; text: string; at: number }>;
  };
}

function seedCloudConversation(
  id: string,
  updatedAtMs: number,
  messages: Array<{ id: string; text: string; role: string; createdAtMs: number }>,
): void {
  fake.store.set(`nexus_users/test-uid/conversations/${id}`, {
    title: `Cloud ${id}`,
    createdAtMs: updatedAtMs - 1000,
    updatedAtMs,
    isScheduled: false,
  });
  for (const m of messages) {
    fake.store.set(`nexus_users/test-uid/conversations/${id}/messages/${m.id}`, {
      text: m.text,
      role: m.role,
      createdAtMs: m.createdAtMs,
    });
  }
}

function cloudKeysForConversation(id: string): string[] {
  return [...fake.store.keys()].filter((k) =>
    k.startsWith(`nexus_users/test-uid/conversations/${id}`),
  );
}

async function main(): Promise<void> {
  // --- H36: syncUp as the owner must never upload a second pairing's chat.
  await checkAsync('H36: second pairing chat never reaches the cloud on owner syncUp', async () => {
    claimSession('chat-second', 'pairing-b');
    writeLocalChat('chat-second', 5000, [
      { role: 'user', text: 'second pairing secret turn', at: 4000 },
      { role: 'model', text: 'second pairing secret reply', at: 4100 },
    ]);
    writeLocalChat('chat-owner', 5000, [
      { role: 'user', text: 'owner turn', at: 4000 },
      { role: 'model', text: 'owner reply', at: 4100 },
    ]);
    fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'data', 'memory.md'), '- Owner fact one.\n', 'utf-8');
    const up = await dm.syncUp('legacy');
    assert.ok(up.conversations >= 1, `expected >=1 conversation upserted, got ${String(up.conversations)}`);
    // Negative control: zero keys for the second pairing's conversation
    // or any of its messages exist in the cloud mock.
    assert.deepEqual(
      cloudKeysForConversation('chat-second'),
      [],
      'second pairing chat leaked into the owner cloud',
    );
    assert.ok(
      cloudKeysForConversation('chat-owner').length > 0,
      'owner chat was not uploaded',
    );
    const ownerMsgKeys = cloudKeysForConversation('chat-owner').filter((k) =>
      k.includes('/messages/'),
    );
    assert.equal(ownerMsgKeys.length, 2, `expected 2 owner messages, got ${String(ownerMsgKeys.length)}`);
    const leakedText = [...fake.store.values()].some(
      (v) =>
        typeof v === 'object' &&
        v !== null &&
        typeof (v as Record<string, unknown>).text === 'string' &&
        ((v as Record<string, unknown>).text as string).includes('second pairing secret'),
    );
    assert.equal(leakedText, false, 'second pairing message text found in the cloud mock');
  });

  // --- H37: syncDown merges instead of wholesale-replacing.
  await checkAsync('H37: syncDown preserves local-only turns when the cloud is newer', async () => {
    const localMsgs = [
      { role: 'user' as const, text: 'local only question', at: 1000 },
      { role: 'model' as const, text: 'local only answer', at: 1100 },
      { role: 'user' as const, text: 'shared turn', at: 1200 },
    ];
    writeLocalChat('chat-merge', 1000, localMsgs);
    // The shared turn already exists in the cloud under its derived id.
    seedCloudConversation('chat-merge', 2000, [
      {
        id: derivedCloudId('user', 'shared turn', 1200),
        text: 'shared turn',
        role: 'USER',
        createdAtMs: 1200,
      },
      { id: 'app-msg-1', text: 'cloud only turn', role: 'ASSISTANT', createdAtMs: 1300 },
    ]);
    const down = await dm.syncDown('legacy');
    assert.equal(down.messagesPreserved, 2, `expected 2 local-only preserved, got ${String(down.messagesPreserved)}`);
    assert.equal(down.messagesDropped, 0, `expected 0 dropped, got ${String(down.messagesDropped)}`);
    const after = readLocalChat('chat-merge');
    const texts = after.messages.map((m) => m.text);
    assert.ok(texts.includes('local only question'), 'local-only question lost');
    assert.ok(texts.includes('local only answer'), 'local-only answer lost');
    assert.ok(texts.includes('cloud only turn'), 'cloud turn missing');
    assert.equal(
      texts.filter((t) => t === 'shared turn').length,
      1,
      'shared turn duplicated by the merge',
    );
    assert.equal(after.messages.length, 4, `expected 4 merged messages, got ${String(after.messages.length)}`);
    // Sorted by timestamp.
    const ats = after.messages.map((m) => m.at);
    assert.deepEqual(ats, [...ats].sort((a, b) => a - b), 'merged messages not sorted by time');
  });

  // --- H37 cap: the 500-message cap drops the oldest and counts it.
  await checkAsync('H37: merge cap drops oldest local-only turns and counts them', async () => {
    const localMsgs: Array<{ role: 'user' | 'model'; text: string; at: number }> = [];
    for (let i = 0; i < 600; i++) {
      localMsgs.push({ role: i % 2 === 0 ? 'user' : 'model', text: `cap turn ${String(i)}`, at: 1000 + i });
    }
    writeLocalChat('chat-cap', 1000, localMsgs);
    seedCloudConversation('chat-cap', 2000, [
      { id: 'app-newest', text: 'cloud newest', role: 'ASSISTANT', createdAtMs: 10000 },
    ]);
    const down = await dm.syncDown('legacy');
    assert.equal(down.messagesDropped, 101, `expected 101 dropped, got ${String(down.messagesDropped)}`);
    assert.equal(down.messagesPreserved, 499, `expected 499 preserved, got ${String(down.messagesPreserved)}`);
    const after = readLocalChat('chat-cap');
    assert.equal(after.messages.length, 500, `expected 500 kept, got ${String(after.messages.length)}`);
    assert.ok(after.messages.some((m) => m.text === 'cloud newest'), 'cloud message dropped');
    assert.ok(!after.messages.some((m) => m.text === 'cap turn 0'), 'oldest turn should be dropped');
  });

  // --- L93: facts past 500 are no longer silently truncated.
  await checkAsync('L93: listFacts returns all facts past the old 500 limit', async () => {
    // Clear the facts pool (the H36 test's syncUp uploaded one fact).
    for (const key of [...fake.store.keys()]) {
      if (key.startsWith('nexus_users/test-uid/facts/')) fake.store.delete(key);
    }
    for (let i = 0; i < 1200; i++) {
      fake.store.set(`nexus_users/test-uid/facts/fact-${String(i)}`, {
        text: `Paged fact ${String(i)}`,
        createdAtMs: i,
        updatedAtMs: i,
        pairing: 'legacy',
      });
    }
    const paged = await dm.listFactsPaged('legacy');
    assert.equal(paged.total, 1200, `expected total 1200, got ${String(paged.total)}`);
    assert.equal(paged.facts.length, 1200, `expected 1200 facts, got ${String(paged.facts.length)}`);
    const flat = await dm.listFacts('legacy');
    assert.equal(flat.length, 1200, `listFacts returned ${String(flat.length)}, expected 1200`);
  });

  // --- L95: rewriting memory.md must not re-bump every fact's updatedAtMs.
  await checkAsync('L95: syncUp skips unchanged facts even after a memory.md rewrite', async () => {
    // Clean the facts pool seeded by the L93 test so counts are exact.
    for (const key of [...fake.store.keys()]) {
      if (key.startsWith('nexus_users/test-uid/facts/')) fake.store.delete(key);
    }
    fs.writeFileSync(
      path.join(tmp, 'data', 'memory.md'),
      '- Stable fact A.\n- Stable fact B.\n',
      'utf-8',
    );
    const first = await dm.syncUp('legacy');
    assert.equal(first.facts, 2, `expected 2 facts upserted, got ${String(first.facts)}`);
    const before = new Map<string, number>();
    for (const [key, value] of fake.store) {
      if (key.startsWith('nexus_users/test-uid/facts/')) {
        before.set(key, (value as Record<string, unknown>).updatedAtMs as number);
      }
    }
    // Rewrite the file with identical content (bumps mtime, changes nothing).
    await new Promise((resolve) => setTimeout(resolve, 5));
    fs.writeFileSync(
      path.join(tmp, 'data', 'memory.md'),
      '- Stable fact A.\n- Stable fact B.\n',
      'utf-8',
    );
    const second = await dm.syncUp('legacy');
    assert.equal(second.facts, 0, `expected 0 facts re-upserted, got ${String(second.facts)}`);
    for (const [key, updatedAtMs] of before) {
      const now = (fake.store.get(key) as Record<string, unknown>).updatedAtMs as number;
      assert.equal(now, updatedAtMs, `fact ${key} updatedAtMs churned ${String(updatedAtMs)} -> ${String(now)}`);
    }
  });

  // --- L97: syncDown claims imports and never overwrites a foreign session.
  await checkAsync('L97: syncDown claims an imported conversation for the caller', async () => {
    seedCloudConversation('chat-import', 5000, [
      { id: 'app-imp-1', text: 'imported turn', role: 'USER', createdAtMs: 4000 },
    ]);
    const down = await dm.syncDown('legacy');
    assert.ok(down.conversations >= 1, 'imported conversation was not synced down');
    assert.equal(
      getSessionOwner('chat-import'),
      'legacy',
      'imported conversation was not claimed for the owner',
    );
    const local = readLocalChat('chat-import');
    assert.ok(local.messages.some((m) => m.text === 'imported turn'), 'imported message missing locally');
  });

  await checkAsync('L97: syncDown skips a cloud row colliding with a second pairing session', async () => {
    claimSession('chat-collide', 'pairing-b');
    writeLocalChat('chat-collide', 1000, [
      { role: 'user', text: 'pairing-b private turn', at: 900 },
    ]);
    seedCloudConversation('chat-collide', 5000, [
      { id: 'app-col-1', text: 'cloud intruder turn', role: 'USER', createdAtMs: 4000 },
    ]);
    const down = await dm.syncDown('legacy');
    assert.ok(down.skipped >= 1, 'colliding cloud row was not skipped');
    const local = readLocalChat('chat-collide');
    assert.deepEqual(
      local.messages.map((m) => m.text),
      ['pairing-b private turn'],
      'second pairing local chat was overwritten by the cloud row',
    );
    assert.equal(local.updatedAt, 1000, 'colliding local chat updatedAt changed');
  });

  // --- M82: continueInSite merges local-only turns when the cloud is newer.
  await checkAsync('M82: continueInSite preserves local-only turns when the cloud is newer', async () => {
    writeLocalChat('chat-handoff', 1000, [
      { role: 'user', text: 'handoff local question', at: 1000 },
      { role: 'model', text: 'handoff local answer', at: 1100 },
    ]);
    seedCloudConversation('chat-handoff', 2000, [
      { id: 'app-ho-1', text: 'handoff cloud turn', role: 'ASSISTANT', createdAtMs: 1300 },
    ]);
    const result = await handoff.continueInSite('chat-handoff', undefined, 'legacy');
    assert.equal(result.localMessagesPreserved, 2, `expected 2 preserved, got ${String(result.localMessagesPreserved)}`);
    assert.equal(result.localMessagesDropped, 0, `expected 0 dropped, got ${String(result.localMessagesDropped)}`);
    assert.equal(result.messageCount, 3, `expected 3 merged messages, got ${String(result.messageCount)}`);
    const after = readLocalChat('chat-handoff');
    const texts = after.messages.map((m) => m.text);
    assert.ok(texts.includes('handoff local question'), 'local-only question lost in handoff');
    assert.ok(texts.includes('handoff local answer'), 'local-only answer lost in handoff');
    assert.ok(texts.includes('handoff cloud turn'), 'cloud turn missing after handoff');
  });

  await checkAsync('M82: continueInSite keeps the local chat untouched when local is newer', async () => {
    writeLocalChat('chat-handoff-new', 9000, [
      { role: 'user', text: 'newer local turn', at: 8000 },
    ]);
    seedCloudConversation('chat-handoff-new', 2000, [
      { id: 'app-hn-1', text: 'older cloud turn', role: 'ASSISTANT', createdAtMs: 1300 },
    ]);
    const result = await handoff.continueInSite('chat-handoff-new', undefined, 'legacy');
    assert.equal(result.messageCount, 1, 'newer local chat should be returned untouched');
    const after = readLocalChat('chat-handoff-new');
    assert.deepEqual(
      after.messages.map((m) => m.text),
      ['newer local turn'],
      'newer local chat was modified',
    );
  });

  // --- R1 H3: legacy facts are visible to a re-paired owner pairing.
  await checkAsync('R1 H3: listFacts shows legacy + own facts to a re-paired owner pairing', async () => {
    setPairingRegistryMirrorForTests(null);
    resetPairingRegistryForTests();
    // First registration claims ownership — this is the owner's
    // second browser (re-paired), not a stranger.
    registerPairing('pairing-owner');
    for (const key of [...fake.store.keys()]) {
      if (key.startsWith('nexus_users/test-uid/facts/')) fake.store.delete(key);
    }
    fake.store.set('nexus_users/test-uid/facts/fact-legacy', {
      text: 'Legacy fact for owner.', createdAtMs: 1, updatedAtMs: 1, pairing: 'legacy',
    });
    fake.store.set('nexus_users/test-uid/facts/fact-own', {
      text: 'Second browser fact.', createdAtMs: 2, updatedAtMs: 2, pairing: 'pairing-owner',
    });
    fake.store.set('nexus_users/test-uid/facts/fact-foreign', {
      text: 'Foreign pairing fact.', createdAtMs: 3, updatedAtMs: 3, pairing: 'pairing-b',
    });
    const facts = await dm.listFacts('pairing-owner');
    const texts = facts.map((f) => f.text);
    assert.ok(texts.includes('Legacy fact for owner.'), 'legacy fact must be visible to the re-paired owner');
    assert.ok(texts.includes('Second browser fact.'), 'own pairing fact must be visible');
    assert.ok(!texts.includes('Foreign pairing fact.'), 'foreign pairing fact must stay hidden');
    // R2-P3-S16-M1: the owner pool is symmetric — the legacy browser
    // sees the owner pairing's facts too (same human), never a
    // foreign pairing's.
    const legacyFacts = await dm.listFacts('legacy');
    assert.deepEqual(
      legacyFacts.map((f) => f.text),
      ['Legacy fact for owner.', 'Second browser fact.'],
      'legacy browser must see the shared owner pool, not foreign facts',
    );
  });

  // --- R1 H3: syncUp stamps pairing: owner, never re-pushes visible
  // facts, and migrates pairing-stamped owner facts to legacy.
  await checkAsync('R1 H3: syncUp stamps pairing: owner, skips visible facts, migrates to legacy', async () => {
    // R2-P2-S16-L8: an owner pairing shares the legacy memory file.
    fs.writeFileSync(
      path.join(tmp, 'data', 'memory.md'),
      '- Second browser new fact.\n',
      'utf-8',
    );
    const up = await dm.syncUp('pairing-owner');
    assert.equal(up.facts, 1, `expected 1 fact upserted, got ${String(up.facts)}`);
    const stored = [...fake.store.entries()].find(
      ([, v]) => (v as Record<string, unknown>).text === 'Second browser new fact.',
    );
    assert.ok(stored, 'new fact must be in the cloud mock');
    assert.strictEqual(
      (stored[1] as Record<string, unknown>).pairing,
      'pairing-owner',
      'syncUp must stamp the upsert with pairing: owner',
    );
    // Second run: the fact is visible now (ownerMatches), so no re-push.
    const up2 = await dm.syncUp('pairing-owner');
    assert.equal(up2.facts, 0, `expected 0 facts re-upserted, got ${String(up2.facts)}`);
    // The pairing-stamped fact seeded in the previous check was
    // re-homed to legacy by the migration pass inside syncUp.
    const migrated = [...fake.store.entries()].find(
      ([, v]) => (v as Record<string, unknown>).text === 'Second browser fact.',
    );
    assert.ok(migrated, 'migrated fact must still exist');
    assert.strictEqual(
      (migrated[1] as Record<string, unknown>).pairing,
      'legacy',
      'pairing-stamped owner fact must be re-homed to legacy',
    );
    const legacyFacts = await dm.listFacts('legacy');
    assert.ok(
      legacyFacts.some((f) => f.text === 'Second browser fact.'),
      're-homed fact must be visible to the legacy browser',
    );
    // The migration is a no-op for the legacy owner itself.
    assert.strictEqual(await dm.migrateOwnerPairingFactsToLegacy('legacy'), 0);
  });

  // --- R1 L2: getStatus counts legacy-owned chats for a re-paired
  // owner pairing (ownerMatches, like syncUp).
  await checkAsync('R1 L2: getStatus counts legacy-owned chats for a re-paired owner pairing', async () => {
    // A legacy-owned chat: no session-owner record at all.
    writeLocalChat('chat-legacy-unclaimed', 6000, [
      { role: 'user', text: 'legacy chat turn', at: 5000 },
    ]);
    // The cloud path reports cloud counts, not local chats — the
    // local-count path is the fallback with the cloud handle off.
    dm.setDurableMemoryCloudHandleForTests(null);
    try {
      const status = await dm.getStatus('pairing-owner');
      assert.ok(
        status.counts.conversations >= 1,
        `expected >=1 local conversation for the re-paired owner, got ${String(status.counts.conversations)}`,
      );
    } finally {
      dm.setDurableMemoryCloudHandleForTests({ db: fake as never, uid: 'test-uid' });
    }
  });

  // --- R2 L2-R: getStatus counts cloud conversations for a re-paired
  // owner pairing (isOwnerKey), not just for the legacy key — the old
  // `owner === 'legacy'` gate reported 0 here while facts counted
  // fine. A foreign pairing still gets 0.
  await checkAsync('R2 L2-R: getStatus counts cloud conversations for a re-paired owner pairing', async () => {
    seedCloudConversation('cloud-status-a', 7000, [
      { id: 'm1', text: 'cloud status turn a', role: 'user', createdAtMs: 6000 },
    ]);
    seedCloudConversation('cloud-status-b', 7000, [
      { id: 'm1', text: 'cloud status turn b', role: 'user', createdAtMs: 6000 },
    ]);
    // Every conversation doc in the cloud collection, including ones
    // seeded by earlier checks — getStatus counts the whole collection.
    const expected = [...fake.store.keys()].filter((k) =>
      /^nexus_users\/test-uid\/conversations\/[^/]+$/.test(k),
    ).length;
    assert.ok(expected >= 2, `test setup must seed >=2 cloud conversations, got ${String(expected)}`);
    const ownerStatus = await dm.getStatus('pairing-owner');
    assert.strictEqual(
      ownerStatus.counts.conversations,
      expected,
      `re-paired owner must see all ${String(expected)} cloud conversations, got ${String(ownerStatus.counts.conversations)}`,
    );
    const legacyStatus = await dm.getStatus('legacy');
    assert.strictEqual(
      legacyStatus.counts.conversations,
      expected,
      `legacy owner must see all ${String(expected)} cloud conversations, got ${String(legacyStatus.counts.conversations)}`,
    );
    const foreignStatus = await dm.getStatus('pairing-b');
    assert.strictEqual(
      foreignStatus.counts.conversations,
      0,
      `foreign pairing must see 0 cloud conversations, got ${String(foreignStatus.counts.conversations)}`,
    );
  });

  console.log(`\nmemory-sync (a20): ${String(checks - failures.length)}/${String(checks)} checks passed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  FAILED: ${f}`);
    process.exitCode = 1;
  }
}

try {
  await main();
} finally {
  dm.setDurableMemoryCloudHandleForTests(null);
  fs.rmSync(tmp, { recursive: true, force: true });
}
