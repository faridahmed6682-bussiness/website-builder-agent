// Independent-auditor follow-up fixes (full-code audit, Phase 2).
//
// M1 (ERR-L5 half-fix): verifyBuiltSite's buildTestSkipped used to die in
// the success brief — no caller read it, so a no-script project delivered
// "Preview OK" with nothing saying the build/tests never ran. The loops
// now mirror noteVisualQaSkipped with noteBuildTestSkipped, appended to
// the delivered committedText at every ok-path site (both loops), and the
// chat-HTML auto-deploy sites name the skip in their action text.
// M2 (MEM-M1 skip-branch write guard): the guard keyed on message
// LENGTH, but the merge caps at 500 — N new cloud messages displacing N
// oldest local ones left the length at 500 and the write never happened.
// The guard now keys on the derived-id set (content change).
// M3 (MEM-L2 stale legacy chat files): the first hash-file write now
// unlinks the legacy file, and listings dedupe by stored chat.id,
// preferring the hash file — one chat is listed once.
// F1 (M3 follow-up): the unlink is gated on the hash-file write
// succeeding — a failed write leaves the legacy file (the only copy
// of a pre-hash chat) intact, in both saveChatTurn and
// updateChatSummary. The other three M3 writers (durableMemory,
// handoff, perChatMemory) already gate correctly: their writeFile is
// an un-swallowed await, so a failure throws / skips the unlink
// before it runs — no change needed there.
// L1: grep_search / find_by_name carry timeout: 30_000 like server.ts.
// L2: app.set('trust proxy', 1) so the pair throttle keys on the real
// client IP behind Render's single proxy hop, not one global bucket.
// L3: leasedKeyReserved is set only when a reservation actually ran —
// a store without reserveDailyUse must record the success as a fresh
// use (alreadyReserved:false), not consume a phantom reservation.
// L4: rejectUpgrade uses socket.end(data) so the 403 bytes flush
// before close (both liveScreencastProxy.ts and voiceLive.ts).
// M4 (ERR-M4 RAM leg): NOT fixed here — see the header note in
// antigravity.ts: the FetchLike type is arrayBuffer-only, so a streaming
// byte-counting fetch needs a contract change; the 200 MB cap before
// writing is still pinned in test-err-fixes.ts. Deliberately left
// documented rather than half-fixed.
//
// Run: npx tsx server/agent/__tests__/test-audit-sec-followup.ts (exit 0 = pass)
// No live services: all state lives in a temp cwd; the cloud is an
// in-memory fake Firestore; the Live socket is a fake; fetch is stubbed.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI, GenerateContentResponse } from '@google/genai';
import type { LiveConnectCallbacks, LiveConnectFn, LiveConnectInput, LiveRecorder } from '../voiceLive.ts';

process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-sec-followup-'));
await fs.promises.mkdir(path.join(tmpDir, 'data'), { recursive: true });
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const memory = await import('../memory.ts');
const dm = await import('../durableMemory.ts');
const pcm = await import('../perChatMemory.ts');
const voiceLive = await import('../voiceLive.ts');
const { runGeminiAgentLoop, newTurnCheckpoint } = await import('../apiOrchestrator.ts');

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
async function readRepo(rel: string): Promise<string> {
  // Tests chdir to a temp dir — read source from the real repo root,
  // which is the parent of this file's directory tree via import.meta.
  const here = path.dirname(new URL(import.meta.url).pathname);
  const repoRoot = path.resolve(here, '..', '..', '..');
  return fs.promises.readFile(path.join(repoRoot, rel), 'utf-8');
}

// ---------------------------------------------------------------- M1
console.log('M1 — no-script project must surface build/test NOT verified in the delivered text:');
function geminiChunk(parts: Array<Record<string, unknown>>): GenerateContentResponse {
  const chunk = new GenerateContentResponse();
  (chunk as unknown as { candidates: unknown }).candidates = [{ content: { role: 'model', parts } }];
  return chunk;
}
function fakeGeminiClient(script: Array<Array<Record<string, unknown>>>): { client: unknown; rounds: () => number } {
  let chatRounds = 0;
  const fakeChat = {
    sendMessageStream(): Promise<AsyncGenerator<GenerateContentResponse>> {
      const i = chatRounds++;
      const parts = script[Math.min(i, script.length - 1)];
      async function* gen(): AsyncGenerator<GenerateContentResponse> {
        await Promise.resolve();
        yield geminiChunk(parts);
      }
      return Promise.resolve(gen());
    },
  };
  const client = Object.assign(new GoogleGenAI({ apiKey: 'fake-key-followup' }), {
    chats: { create: () => fakeChat },
    models: {
      generateContent: async () => {
        await Promise.resolve();
        return { text: 'APPROVED', usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 6 } };
      },
    },
  });
  return { client, rounds: () => chatRounds };
}
await check('a no-script build delivers the build/test NOT verified note, not a bare Preview OK', async () => {
  const sessionId = 'sec-followup-m1';
  const dir = path.join(tmpDir, 'projects', sessionId);
  await fs.promises.mkdir(dir, { recursive: true });
  const GOOD_HTML = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Test page</title><meta name="description" content="A test page."><meta property="og:title" content="Test page"></head><body style="color:#0f172a;background-color:#ffffff"><h1>Test page</h1><p>Real page with real visible text for testing.</p></body></html>';
  // Serve the session's project files from disk (same stub shape as
  // test-err-fixes.ts) so the live-preview check can run with no server.
  // Content types mirror a real static server — the write path
  // auto-injects PWA tags (manifest, icon.svg, sw.js), and the asset
  // check flags a 200 with the wrong content-type as broken.
  const contentTypeFor = (file: string): string => {
    if (file.endsWith('.svg')) return 'image/svg+xml';
    if (file.endsWith('.png')) return 'image/png';
    if (file.endsWith('.js')) return 'text/javascript';
    if (file.endsWith('.webmanifest')) return 'application/manifest+json';
    if (file.endsWith('.json')) return 'application/json';
    if (file.endsWith('.css')) return 'text/css';
    return 'text/html';
  };
  const realFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = ((url: string | URL): Promise<Response> => {
    const u = new URL(String(url));
    const rel = u.pathname.replace(new RegExp(`^/projects/${sessionId}/`), '');
    const file = path.join(dir, rel);
    if (rel !== u.pathname && fs.existsSync(file) && fs.statSync(file).isFile()) {
      return Promise.resolve(new Response(fs.readFileSync(file), { status: 200, headers: { 'content-type': contentTypeFor(file) } }));
    }
    return Promise.resolve(new Response('Not found', { status: 404 }));
  }) as typeof fetch;
  try {
    const checkpoint = newTurnCheckpoint();
    checkpoint.planCompleted = true;
    checkpoint.skillsRead = ['frontend-design'];
    const { client } = fakeGeminiClient([
      [{ functionCall: { name: 'write_to_file', args: { TargetFile: `projects/${sessionId}/index.html`, CodeContent: GOOD_HTML } } }],
      [{ text: 'The page is built.' }],
    ]);
    // A package.json with NO scripts — the project has nothing to build
    // or test, so the build/test step is skipped, not passed.
    await fs.promises.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'plain' }), 'utf-8');
    const text = await runGeminiAgentLoop(
      client as never,
      'fake-model-followup',
      'general',
      { sessionId, isFirstBuildOfSession: true },
      [],
      'build a test landing page',
      'build a test landing page',
      () => {},
      { sessionId },
      undefined,
      true,
      undefined,
      checkpoint,
    );
    assert.ok(fs.existsSync(path.join(dir, 'index.html')), 'the written page must exist');
    assert.ok(text.includes('The page is built.'), 'the terminal text must be delivered');
    assert.ok(
      text.includes('build/test NOT verified'),
      `the delivered text must say the build/test was NOT verified, got: ${text.slice(0, 600)}`,
    );
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  }
});
await check('noteBuildTestSkipped is called at every visual-QA note site (both loops)', async () => {
  const src = await readRepo('server/agent/apiOrchestrator.ts');
  const visualCalls = (src.match(/noteVisualQaSkipped\(verification\);/g) || []).length;
  const buildCalls = (src.match(/noteBuildTestSkipped\(verification\);/g) || []).length;
  assert.ok(visualCalls >= 6, `expected >= 6 visual-QA note sites, got ${visualCalls}`);
  assert.equal(buildCalls, visualCalls, `every visual-QA note site must also note a skipped build/test (visual ${visualCalls}, build ${buildCalls})`);
  assert.equal((src.match(/const noteBuildTestSkipped/g) || []).length, 2, 'both loops must define noteBuildTestSkipped');
  assert.ok(src.includes('verification.buildTestSkipped ? ` (build/test NOT verified:'), 'the chat-HTML deploy sites must name the skip in their action text');
});

// ---------------------------------------------------------------- M2
console.log('M2 — syncDown skip branch lands cloud messages into a 500-message local chat:');
// In-memory fake Firestore (same shape as test-mem-others.ts).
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
await check('cloud messages arriving into a 500-message local chat land (length stays 500)', async () => {
  const sessionId = 'sec-followup-m2';
  const base = 1_700_000_000_000;
  const localMessages = Array.from({ length: 500 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'model',
    text: `local turn ${String(i)}`,
    at: base + i,
  }));
  await fs.promises.mkdir(chatsDir(), { recursive: true });
  await fs.promises.writeFile(
    path.join(chatsDir(), `${memory.chatFileStem(sessionId)}.json`),
    JSON.stringify({ id: sessionId, title: 'm2', createdAt: base, updatedAt: base + 5000, messages: localMessages }),
    'utf-8',
  );
  // Cloud row is OLDER than the local row (skip branch), but holds 5
  // messages the local lacks, all NEWER than every local message — the
  // merge caps at 500, so they displace the 5 oldest and the merged
  // length stays exactly 500. The old length guard skipped the write.
  const convPath = `nexus_users/test-uid/conversations/${sessionId}`;
  fake.store.set(convPath, { title: 'Cloud title', createdAtMs: base - 10000, updatedAtMs: base + 4000 });
  const overlapId = `site-${String(base)}-${hashText('user\nlocal turn 0')}`;
  fake.store.set(`${convPath}/messages/${overlapId}`, { text: 'local turn 0', role: 'user', createdAtMs: base });
  for (let j = 0; j < 5; j++) {
    fake.store.set(`${convPath}/messages/cloud-only-m2-${String(j)}`, { text: `phone turn ${String(j)}`, role: 'model', createdAtMs: base + 1000 + j });
  }
  await dm.syncDown('legacy');
  const after = await memory.loadChat(sessionId);
  assert.ok(after, 'local chat must still exist');
  assert.equal(after.messages.length, 500, 'the merged chat must stay capped at 500');
  for (let j = 0; j < 5; j++) {
    assert.ok(after.messages.some((m) => m.text === `phone turn ${String(j)}`), `cloud message phone turn ${String(j)} must have landed locally`);
  }
  assert.ok(!after.messages.some((m) => m.text === 'local turn 0'), 'the displaced oldest local turn must be gone (cap displacement)');
  assert.equal(after.updatedAt, base + 5000, 'the local updatedAt must be untouched (the local row still wins)');
});
dm.setDurableMemoryCloudHandleForTests(null);

// ---------------------------------------------------------------- M3
console.log('M3 — legacy chat files are retired on first hash-file write; listings never duplicate:');
await check('first post-fix turn deletes the legacy chat file and lists the chat once', async () => {
  const sessionId = 'sec-followup-m3a';
  await fs.promises.mkdir(chatsDir(), { recursive: true });
  await fs.promises.writeFile(
    path.join(chatsDir(), 'sec-followup-m3a.json'),
    JSON.stringify({ id: sessionId, title: 'old', createdAt: 1000, updatedAt: 2000, messages: [{ role: 'user', text: 'old turn', at: 2000 }] }),
    'utf-8',
  );
  await memory.saveChatTurn(sessionId, 'new turn', 'new reply');
  assert.ok(!fs.existsSync(path.join(chatsDir(), 'sec-followup-m3a.json')), 'the legacy file must be gone after the first hash-file write');
  assert.ok(fs.existsSync(path.join(chatsDir(), `${memory.chatFileStem(sessionId)}.json`)), 'the hash file must hold the chat');
  const listed = await memory.listChats();
  assert.equal(listed.filter((c) => c.id === sessionId).length, 1, 'listChats must return the chat exactly once');
});
await check('a still-duplicated disk (legacy + hash) lists the chat once, preferring the hash file', async () => {
  const sessionId = 'sec-followup-m3b';
  await fs.promises.mkdir(chatsDir(), { recursive: true });
  await fs.promises.writeFile(
    path.join(chatsDir(), 'sec-followup-m3b.json'),
    JSON.stringify({ id: sessionId, title: 'stale title', createdAt: 1000, updatedAt: 2000, messages: [{ role: 'user', text: 'stale turn', at: 2000 }] }),
    'utf-8',
  );
  await fs.promises.writeFile(
    path.join(chatsDir(), `${memory.chatFileStem(sessionId)}.json`),
    JSON.stringify({ id: sessionId, title: 'current title', createdAt: 1000, updatedAt: 9000, messages: [{ role: 'user', text: 'current turn', at: 9000 }] }),
    'utf-8',
  );
  const listed = await memory.listChats();
  const hits = listed.filter((c) => c.id === sessionId);
  assert.equal(hits.length, 1, 'listChats must dedupe the legacy + hash pair');
  assert.equal(hits[0].title, 'current title', 'the dedupe must prefer the hash file');
  const status = await dm.getStatus('legacy');
  const m3Count = (await memory.listChats()).filter((c) => c.id === sessionId).length;
  assert.equal(m3Count, 1, 'listChats must count the chat once');
  assert.ok(status.counts.conversations >= 1, 'getStatus must see the chat');
});
await check('dedupe prefers the hash file even when the stored id is the sanitised form (a/b -> a_b)', async () => {
  // The filename hashes the RAW id, the stored id is the sanitised form,
  // so the preference must not recompute the stem from the stored id:
  // chatFileStem('a_b') hashes 'a_b', but the file hashes 'a/b'.
  const rawId = 'sec/m3slash';
  const storedId = 'sec_m3slash';
  await fs.promises.mkdir(chatsDir(), { recursive: true });
  await fs.promises.writeFile(
    path.join(chatsDir(), `${storedId}.json`),
    JSON.stringify({ id: storedId, title: 'stale title', createdAt: 1000, updatedAt: 2000, messages: [{ role: 'user', text: 'stale turn', at: 2000 }] }),
    'utf-8',
  );
  await fs.promises.writeFile(
    path.join(chatsDir(), `${memory.chatFileStem(rawId)}.json`),
    JSON.stringify({ id: storedId, title: 'current title', createdAt: 1000, updatedAt: 9000, messages: [{ role: 'user', text: 'current turn', at: 9000 }] }),
    'utf-8',
  );
  assert.notEqual(memory.chatFileStem(rawId), memory.chatFileStem(storedId), 'the stems must differ (precondition: stem cannot be recomputed from the stored id)');
  const listed = await memory.listChats();
  const hits = listed.filter((c) => c.id === storedId);
  assert.equal(hits.length, 1, 'listChats must dedupe the legacy + hash pair');
  assert.equal(hits[0].title, 'current title', 'the dedupe must prefer the hash file, not the stale legacy file');
});
await check('first per-chat memory write deletes the legacy .memory.json', async () => {
  const conversationId = 'sec-followup-m3c';
  await fs.promises.mkdir(chatsDir(), { recursive: true });
  await fs.promises.writeFile(
    path.join(chatsDir(), 'sec-followup-m3c.memory.json'),
    JSON.stringify({ conversationId, summary: 'old', decisions: [], workDone: [], openItems: [], summarizedUpToMs: 0, summarizedTurnCount: 0, updatedAtMs: 1000, schemaVersion: 1 }),
    'utf-8',
  );
  const rec = await pcm.recordChatTurn(conversationId, {
    userText: 'do a thing',
    assistantText: 'did it',
    toolsUsed: ['write_to_file'],
    filesChanged: ['projects/sec-followup-m3c/index.html'],
  });
  assert.ok(rec, 'recordChatTurn must return the memory record');
  assert.ok(!fs.existsSync(path.join(chatsDir(), 'sec-followup-m3c.memory.json')), 'the legacy .memory.json must be gone after the first hash-file write');
  assert.ok(fs.existsSync(path.join(chatsDir(), `${pcm.memoryFileStem(conversationId)}.memory.json`)), 'the hash .memory.json must hold the record');
  const status = await pcm.getPerChatMemoryStatus('legacy');
  assert.ok(status.counts.chatsWithMemory >= 1, 'per-chat status must see the chat');
});
await check('F1: a failed hash-file write leaves the legacy chat file intact (saveChatTurn)', async () => {
  const sessionId = 'sec-followup-f1a';
  await fs.promises.mkdir(chatsDir(), { recursive: true });
  const legacyFile = path.join(chatsDir(), 'sec-followup-f1a.json');
  const legacyBody = JSON.stringify({ id: sessionId, title: 'old', createdAt: 1000, updatedAt: 2000, messages: [{ role: 'user', text: 'old turn', at: 2000 }] });
  await fs.promises.writeFile(legacyFile, legacyBody, 'utf-8');
  // Block the hash-file write: a directory at the hash path makes
  // writeFile fail with EISDIR, while loadChat still falls back to the
  // legacy file — so the turn runs against the only copy.
  const hashPath = path.join(chatsDir(), `${memory.chatFileStem(sessionId)}.json`);
  await fs.promises.mkdir(hashPath);
  await assert.rejects(memory.saveChatTurn(sessionId, 'new turn', 'new reply'));
  assert.ok(fs.existsSync(legacyFile), 'a failed hash-file write must NOT delete the legacy file — it is the only copy of the chat');
  assert.equal(await fs.promises.readFile(legacyFile, 'utf-8'), legacyBody, 'the legacy file must be byte-identical (the failed turn wrote nothing over it)');
  // Unblock and retry: the turn now lands in the hash file and the
  // legacy file is retired as before.
  await fs.promises.rm(hashPath, { recursive: true });
  await memory.saveChatTurn(sessionId, 'new turn', 'new reply');
  assert.ok(!fs.existsSync(legacyFile), 'once the hash-file write succeeds, the legacy file is retired');
  assert.ok(fs.existsSync(hashPath), 'the hash file must hold the chat after the retry');
});
await check('F1: a failed hash-file write leaves the legacy chat file intact (updateChatSummary)', async () => {
  const sessionId = 'sec-followup-f1b';
  await fs.promises.mkdir(chatsDir(), { recursive: true });
  const legacyFile = path.join(chatsDir(), 'sec-followup-f1b.json');
  const legacyBody = JSON.stringify({ id: sessionId, title: 'old', createdAt: 1000, updatedAt: 2000, messages: [{ role: 'user', text: 'old turn', at: 2000 }] });
  await fs.promises.writeFile(legacyFile, legacyBody, 'utf-8');
  const hashPath = path.join(chatsDir(), `${memory.chatFileStem(sessionId)}.json`);
  await fs.promises.mkdir(hashPath);
  await assert.rejects(memory.updateChatSummary(sessionId, 'a summary', 1));
  assert.ok(fs.existsSync(legacyFile), 'a failed hash-file write must NOT delete the legacy file');
  assert.equal(await fs.promises.readFile(legacyFile, 'utf-8'), legacyBody, 'the legacy file must be byte-identical');
  await fs.promises.rm(hashPath, { recursive: true });
  await memory.updateChatSummary(sessionId, 'a summary', 1);
  assert.ok(!fs.existsSync(legacyFile), 'once the hash-file write succeeds, the legacy file is retired');
  const saved = JSON.parse(await fs.promises.readFile(hashPath, 'utf-8')) as { summary?: string };
  assert.equal(saved.summary, 'a summary', 'the hash file must hold the summary after the retry');
});

// ---------------------------------------------------------------- L3
console.log('L3 — a keyStore without reserveDailyUse records the live success as a fresh use:');
const FAKE_LIVE_KEY = 'fake-live-key-no-reserve';
class FakeKeyStoreNoReserve {
  leased = new Map<string, string>();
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
  // NOTE: deliberately no reserveDailyUse / refundDailyUse — the
  // production store always implements them; test fakes may not.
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
    return { sendRealtimeInput: () => {}, sendClientContent: () => {}, close: () => {} };
  };
}
const fakeRecorder: LiveRecorder = { saveTurn: () => Promise.resolve(), recordTurn: () => Promise.resolve() };
await check('no-reserve store: ready records alreadyReserved:false (a real use is counted)', async () => {
  const store = new FakeKeyStoreNoReserve();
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
  }, 'sec-followup-l3', 'legacy');
  await session.start();
  assert.equal(store.successes.length, 1, 'the successful call must record one success');
  assert.equal(store.successes[0].opts?.alreadyReserved, false, 'with no reservation having run, the success must count as a fresh use (alreadyReserved:false), not consume a phantom reservation');
  assert.deepEqual(store.refunds, [], 'a successful setup must not refund');
  await session.close('test-done');
});

// ---------------------------------------------------------------- L1 / L2 / L4
console.log('L1 / L2 / L4 — source pins:');
await check('L1: grep_search and find_by_name carry timeout: 30_000', async () => {
  const src = await readRepo('server/agent/geminiService.ts');
  const grepIdx = src.indexOf("case 'grep_search':");
  const findIdx = src.indexOf("case 'find_by_name':");
  assert.ok(grepIdx >= 0 && findIdx >= 0, 'both tool cases must exist');
  const grepBlock = src.slice(grepIdx, src.indexOf("case 'find_by_name':", grepIdx));
  const findBlock = src.slice(findIdx, src.indexOf("case 'ast_grep_search':", findIdx));
  assert.ok(grepBlock.includes('timeout: 30_000'), 'grep_search execFile must carry a timeout');
  assert.ok(findBlock.includes('timeout: 30_000'), 'find_by_name execFile must carry a timeout');
});
await check('L2: trust proxy is set so the pair throttle keys on the real client IP', async () => {
  const src = await readRepo('server.ts');
  assert.ok(src.includes("if (trustProxyEnabled(process.env)) app.set('trust proxy', 1);"), 'trust proxy only behind a real proxy (A28-H5)');
  assert.ok(src.includes('ip:${throttleIpKey(req.ip)}'), 'the pair throttle still keys on req.ip (now the real client IP)');
});
await check('L4: both rejectUpgrade implementations end the socket instead of write+destroy', async () => {
  const proxySrc = await readRepo('server/agent/liveScreencastProxy.ts');
  const idx = proxySrc.indexOf('function rejectUpgrade(');
  assert.ok(idx >= 0, 'liveScreencastProxy must define rejectUpgrade');
  const body = proxySrc.slice(idx, proxySrc.indexOf('\n}\n', idx));
  assert.ok(body.includes('socket.end('), 'rejectUpgrade must flush with socket.end');
  assert.ok(!body.includes('socket.destroy()'), 'rejectUpgrade must not destroy the socket before the flush');
  // Pass1 A08: voice rejections are accepted upgrades with a coded
  // pre-close error (rejectCoded), never a bare write+destroy.
  const voiceSrc = await readRepo('server/agent/voiceLive.ts');
  assert.ok(voiceSrc.includes('const rejectCoded ='), 'voiceLive must reject via coded pre-close errors');
});

// ---------------------------------------------------------------- summary
console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
