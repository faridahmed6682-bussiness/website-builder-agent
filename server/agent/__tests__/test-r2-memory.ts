// Round-2 MEMORY slice (2026-12-02): server memory bounds.
//
// Run: npx tsx server/agent/__tests__/test-r2-memory.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services, no model calls: daemon tasks are real child
// processes, the build cache / chat history / usage maps / vector
// store / direct-tool cache run against a temp cwd (data/ under it).
// Every check is a NEGATIVE CONTROL — it FAILS on the old behaviour
// and passes only with the fix.
//
//   F1  render.yaml heap cap is 256, not 384 (config assertion).
//   F2  a daemon printing 300 KB keeps at most the 128 KB cap, the
//       list response carries only the tail (no full output field),
//       and a finished task is deleted after the TTL.
//   F3  25 max-size builds stay within the 20-entry / 8 MiB budget;
//       a 600 KB reply is truncated to the 64 KB cap; a >512 KB
//       build is refused; read hits do NOT rewrite build-cache.json.
//   F4  a 500-message chat with 20 KB turns stays within the 512 KB
//       file budget with per-message text capped at 8 KB; an
//       attached image is stored as a file reference, never inline.
//   F5  the global JSON limit is 2 MB and /api/tools/file-write has
//       its own 10 MB parser (config assertion).
//   F6  usage recorded for 500 sessions stays within the 200 cap.
//   F7  the vector store stays at/below 200 entries in memory
//       (250 adds via the real tool path + the cap helper).
//   F9  500 voice turns keep at most the last 200 transcript lines.
//   F12 a 1 MB tool result is not cached; a small one is.
//
// F8 (/api/skills re-serialisation), F10 (deploy-job eviction) and
// F11 (local_rag re-walk) are deliberately NOT fixed here: F8's
// route is outside this branch's server.ts allowance, F10's file
// belongs to the deploy cluster, F11 needs a passage cache design.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SERVER_AUTH_TOKEN = 'test-token-for-r2-memory';
process.env.GEMINI_API_KEY = '';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2-memory-'));
process.chdir(TMP_DIR);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  return Promise.resolve()
    .then(fn)
    .catch((err: unknown) => {
      failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    });
}

async function waitFor(
  cond: () => boolean,
  timeoutMs = 8000,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// F1 + F5 — config assertions (render.yaml / server.ts)
// ---------------------------------------------------------------------------
await check('F1 render.yaml heap cap is 256', async () => {
  const yaml = await fs.readFile(path.join(REPO_ROOT, 'render.yaml'), 'utf-8');
  assert.ok(!yaml.includes('--max-old-space-size=384'), 'old 384 cap still present');
  const m = /--max-old-space-size=(\d+)/.exec(yaml);
  assert.ok(m, 'no max-old-space-size in render.yaml');
  assert.ok(Number(m[1]) <= 256, `heap cap is ${m[1]}, expected <= 256`);
});

await check('F5 global json limit is 2mb with a 10mb file-write parser', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  assert.ok(!src.includes("express.json({ limit: '50mb' })"), 'old 50mb limit still present');
  assert.ok(src.includes("express.json({ limit: '2mb' })"), 'global 2mb limit missing');
  assert.ok(
    src.includes("app.post('/api/tools/file-write', largeBodyGuard, express.json({ limit: '10mb' }))"),
    'file-write 10mb parser missing',
  );
});

// ---------------------------------------------------------------------------
// F2 — daemon background tasks
// ---------------------------------------------------------------------------
const {
  executeServerTool,
  listBackgroundTasks,
  pruneFinishedBackgroundTasks,
  BACKGROUND_TASK_TTL_MS,
} = await import('../geminiService.ts');

await check('F2 daemon output stays bounded after 300 KB of child output', async () => {
  const res = (await executeServerTool('run_command', {
    CommandLine: `node -e "let s=''; for (let i=0;i<3000;i++) s+='x'.repeat(100)+'\\n'; process.stdout.write(s);"`,
    IsDaemon: true,
  })) as Record<string, unknown>;
  assert.ok(res.status === 'running_in_background' || res.status === 'completed', `daemon status ${String(res.status)} (B09-M7: fast exit during startup wait reports completed)`);
  const taskId = String(res.taskId);
  await waitFor(
    () => {
      const t = listBackgroundTasks().find((x) => x.id === taskId);
      return !!t && t.status !== 'running';
    },
    10000,
    'daemon to finish',
  );
  const task = listBackgroundTasks().find((x) => x.id === taskId);
  assert.ok(task, 'task missing from list');
  // The list response must not carry the full retained output at all.
  assert.ok(!('output' in task), 'listBackgroundTasks still returns full output');
  assert.ok(task.outputTail.length <= 2000, `outputTail is ${String(task.outputTail.length)} chars`);
  assert.strictEqual(task.outputTruncated, true, 'output should be marked truncated');
});

await check('F2 finished tasks are deleted after the TTL', () => {
  const before = listBackgroundTasks().length;
  assert.ok(before >= 1, 'expected at least one finished task from the F2a check');
  // Nothing expires before the TTL.
  assert.strictEqual(pruneFinishedBackgroundTasks(Date.now()), 0);
  assert.strictEqual(listBackgroundTasks().length, before);
  // Past the TTL every finished task is gone.
  const removed = pruneFinishedBackgroundTasks(Date.now() + BACKGROUND_TASK_TTL_MS + 1000);
  assert.strictEqual(removed, before);
  assert.strictEqual(listBackgroundTasks().length, 0);
});

// ---------------------------------------------------------------------------
// F3 — build cache
// ---------------------------------------------------------------------------
const {
  getBuildCacheEntry,
  setBuildCacheEntry,
  buildCacheKey,
  buildCacheStats,
  buildCacheTotalBytes,
  BUILD_CACHE_MAX_ENTRIES,
  BUILD_CACHE_MAX_HTML_BYTES,
  BUILD_CACHE_MAX_REPLY_BYTES,
  BUILD_CACHE_MAX_TOTAL_BYTES,
} = await import('../buildCache.ts');

const CACHE_FILE = path.join(TMP_DIR, 'data', 'build-cache.json');

await check('F3 cache stays within entry + byte budget at max-size entries', async () => {
  const bigHtml = `<html>${'a'.repeat(BUILD_CACHE_MAX_HTML_BYTES - 20)}</html>`;
  for (let i = 0; i < 25; i++) {
    const ok = await setBuildCacheEntry({
      key: buildCacheKey(`prompt ${String(i)}`, 'auto', 'coding'),
      prompt: `prompt ${String(i)}`,
      model: 'auto',
      task: 'coding',
      reply: `reply ${String(i)}`,
      html: bigHtml,
      createdAt: Date.now(),
      lastServedAt: Date.now(),
      hits: 0,
      soleFileBuild: true, // R2-P3-S14-M1: only sole-file builds are cacheable
    });
    assert.strictEqual(ok, true, `entry ${String(i)} refused`);
  }
  const stats = buildCacheStats();
  assert.ok(stats.entries <= BUILD_CACHE_MAX_ENTRIES, `entries ${String(stats.entries)} > ${String(BUILD_CACHE_MAX_ENTRIES)}`);
  assert.ok(
    buildCacheTotalBytes() <= BUILD_CACHE_MAX_TOTAL_BYTES,
    `total bytes ${String(buildCacheTotalBytes())} > ${String(BUILD_CACHE_MAX_TOTAL_BYTES)}`,
  );
});

await check('F3 oversized reply is truncated, oversized HTML is refused', async () => {
  const key = buildCacheKey('reply-cap-check', 'auto', 'coding');
  const ok = await setBuildCacheEntry({
    key,
    prompt: 'reply-cap-check',
    model: 'auto',
    task: 'coding',
    reply: 'r'.repeat(BUILD_CACHE_MAX_REPLY_BYTES + 5000),
    html: '<html>ok</html>',
    createdAt: Date.now(),
    lastServedAt: Date.now(),
    hits: 0,
    soleFileBuild: true, // R2-P3-S14-M1: only sole-file builds are cacheable
  });
  assert.strictEqual(ok, true);
  const entry = await getBuildCacheEntry(key);
  assert.ok(entry, 'entry missing');
  assert.ok(
    Buffer.byteLength(entry.reply, 'utf-8') <= BUILD_CACHE_MAX_REPLY_BYTES,
    `stored reply is ${String(Buffer.byteLength(entry.reply, 'utf-8'))} bytes`,
  );
  const refused = await setBuildCacheEntry({
    key: buildCacheKey('too-big-html', 'auto', 'coding'),
    prompt: 'too-big-html',
    model: 'auto',
    task: 'coding',
    reply: 'x',
    html: 'h'.repeat(BUILD_CACHE_MAX_HTML_BYTES + 1),
    createdAt: Date.now(),
    lastServedAt: Date.now(),
    hits: 0,
    soleFileBuild: true, // R2-P3-S14-M1: only sole-file builds are cacheable
  });
  assert.strictEqual(refused, false, 'oversized HTML was stored');
});

await check('F3 read hits do NOT rewrite the cache file', async () => {
  // Wait out the debounced save from the sets above, then snapshot mtime.
  await sleep(6000);
  const before = (await fs.stat(CACHE_FILE)).mtimeMs;
  const key = buildCacheKey('reply-cap-check', 'auto', 'coding'); // small entry, survives the F3 budget eviction above
  for (let i = 0; i < 10; i++) {
    const hit = await getBuildCacheEntry(key);
    assert.ok(hit, 'expected a cache hit');
  }
  await sleep(6000);
  const after = (await fs.stat(CACHE_FILE)).mtimeMs;
  assert.strictEqual(after, before, 'cache file was rewritten by read hits alone');
});

// ---------------------------------------------------------------------------
// F4 — chat history
// ---------------------------------------------------------------------------
const { saveChatTurn, loadChat, chatFileStem, CHAT_MAX_FILE_BYTES, CHAT_MAX_MESSAGE_CHARS } = await import('../memory.ts');

await check('F4 500-message chat with 20 KB turns stays within the file budget', async () => {
  const sessionId = 'r2-memory-chat';
  for (let i = 0; i < 250; i++) {
    await saveChatTurn(sessionId, `user turn ${String(i)} ` + 'u'.repeat(20_000), `assistant turn ${String(i)} ` + 'a'.repeat(20_000));
  }
  const file = await fs.readFile(path.join(TMP_DIR, 'data', 'chats', `${chatFileStem(sessionId)}.json`), 'utf-8');
  assert.ok(
    Buffer.byteLength(file, 'utf-8') <= CHAT_MAX_FILE_BYTES,
    `chat file is ${String(Buffer.byteLength(file, 'utf-8'))} bytes > ${String(CHAT_MAX_FILE_BYTES)}`,
  );
  const chat = await loadChat(sessionId);
  assert.ok(chat, 'chat missing after turns');
  assert.ok(chat.messages.length <= 500, `messages ${String(chat.messages.length)} > 500`);
  for (const m of chat.messages) {
    assert.ok(m.text.length <= CHAT_MAX_MESSAGE_CHARS + 64, `message is ${String(m.text.length)} chars`);
  }
  // The newest turn survives the budget trimming.
  assert.ok(chat.messages.at(-1)?.text.includes('assistant turn 249'), 'newest turn was trimmed away');
});

await check('F4 attached image is stored as a file reference, never inline', async () => {
  const sessionId = 'r2-memory-image';
  const tinyPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  await saveChatTurn(sessionId, 'build this design', 'done', `data:image/png;base64,${tinyPngBase64}`);
  const chat = await loadChat(sessionId);
  assert.ok(chat, 'chat missing after image turn');
  const userMsg = chat.messages.find((m) => m.role === 'user');
  assert.ok(userMsg?.image, 'image reference missing from stored message');
  assert.ok(userMsg.image.startsWith('chat-images/'), `image stored inline or elsewhere: ${userMsg.image.slice(0, 40)}`);
  const stored = await fs.readFile(path.join(TMP_DIR, 'data', userMsg.image), 'utf-8').catch(() => null);
  assert.ok(stored !== null, 'referenced image file does not exist on disk');
  const raw = await fs.readFile(path.join(TMP_DIR, 'data', 'chats', `${chatFileStem(sessionId)}.json`), 'utf-8');
  assert.ok(!raw.includes(tinyPngBase64), 'chat JSON still contains inline base64');
});

// ---------------------------------------------------------------------------
// F6 — per-session usage maps
// ---------------------------------------------------------------------------
const { recordTurnUsage, usageSessionCount, USAGE_MAX_SESSIONS } = await import('../usage.ts');

await check('F6 usage for 500 sessions stays within the session cap', (): void => {
  const totals = {
    requests: 1,
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
    cachedTokens: 0,
    estimated: false,
    toolCalls: 0,
    toolCacheHits: 0,
    directServed: false,
    byTier: { 0: { requests: 1, tokens: 15 }, 1: { requests: 0, tokens: 0 }, 2: { requests: 0, tokens: 0 } },
    byAgent: {
      planner: { requests: 0, tokens: 0 },
      coder: { requests: 0, tokens: 0 },
      reviewer: { requests: 0, tokens: 0 },
      tester: { requests: 0, tokens: 0 },
      'parallel-coder': { requests: 0, tokens: 0 },
      main: { requests: 1, tokens: 15 },
      vision: { requests: 0, tokens: 0 },
    },
    steps: [],
  };
  for (let i = 0; i < 500; i++) {
    recordTurnUsage(`session-${String(i)}`, totals, Date.now() + i);
  }
  assert.ok(
    usageSessionCount() <= USAGE_MAX_SESSIONS,
    `usage sessions ${String(usageSessionCount())} > ${String(USAGE_MAX_SESSIONS)}`,
  );
});

// ---------------------------------------------------------------------------
// F7 — vector store cap in memory
// ---------------------------------------------------------------------------
const { loadStore, enforceVectorStoreCap } = await import('../nexusStore.ts');
const { executeNexusTool } = await import('../nexusTools.ts');

await check('F7 vector store stays at/below 200 entries in memory', async () => {
  for (let i = 0; i < 250; i++) {
    const res = await executeNexusTool('vector_store', { action: 'add', id: `t${String(i)}`, text: `entry ${String(i)}` });
    assert.ok(!('error' in res && res.error), `add ${String(i)} failed: ${JSON.stringify(res)}`);
  }
  const store = await loadStore();
  assert.ok(store.vectorStore.length <= 200, `vector store has ${String(store.vectorStore.length)} entries in memory`);
  // The cap helper itself trims a store pushed past the cap directly.
  for (let i = 0; i < 100; i++) {
    store.vectorStore.push({ id: `direct-${String(i)}`, text: 'x', embedding: [0.1], metadata: {} });
  }
  enforceVectorStoreCap(store);
  assert.ok(store.vectorStore.length <= 200, `cap helper left ${String(store.vectorStore.length)} entries`);
});

// ---------------------------------------------------------------------------
// F9 — voice transcript cap
// ---------------------------------------------------------------------------
const { VoiceLiveSession, VOICE_LIVE_MAX_TRANSCRIPT_TURNS } = await import('../voiceLive.ts');

await check('F9 500 voice turns keep at most the last 200 transcript lines', () => {
  const fakeSocket = { readyState: 1, send: () => {}, on: () => {}, close: () => {} };
  const session = new VoiceLiveSession(fakeSocket as never, {}, 'default', 'legacy');
  const anySession = session as unknown as {
    pendingUser: string;
    pendingAssistant: string;
    userLines: string[];
    assistantLines: string[];
    flushTurn: () => void;
  };
  for (let i = 0; i < 500; i++) {
    anySession.pendingUser = `user turn ${String(i)}`;
    anySession.pendingAssistant = `assistant turn ${String(i)}`;
    anySession.flushTurn();
  }
  assert.ok(
    anySession.userLines.length <= VOICE_LIVE_MAX_TRANSCRIPT_TURNS,
    `userLines ${String(anySession.userLines.length)} > ${String(VOICE_LIVE_MAX_TRANSCRIPT_TURNS)}`,
  );
  assert.ok(
    anySession.assistantLines.length <= VOICE_LIVE_MAX_TRANSCRIPT_TURNS,
    `assistantLines ${String(anySession.assistantLines.length)} > ${String(VOICE_LIVE_MAX_TRANSCRIPT_TURNS)}`,
  );
  assert.ok(anySession.userLines.at(-1) === 'user turn 499', 'newest voice turn was trimmed away');
});

// ---------------------------------------------------------------------------
// F12 — direct-tool cache byte cap
// ---------------------------------------------------------------------------
const { setCachedToolResult, getCachedToolResult, DIRECT_CACHE_MAX_ENTRY_BYTES } = await import('../directTools.ts');

await check('F12 oversized tool result is not cached, small one is', async () => {
  // R2-P3-S20-L4: view_file entries need a real file fingerprint —
  // a result for a nonexistent file is never cached at all.
  await fs.writeFile(path.join(process.cwd(), 'big.txt'), 'big');
  await fs.writeFile(path.join(process.cwd(), 'small.txt'), 'small result');
  const bigArgs = { path: 'big.txt' };
  await setCachedToolResult('view_file', bigArgs, 'x'.repeat(DIRECT_CACHE_MAX_ENTRY_BYTES + 1000));
  const bigHit = await getCachedToolResult('view_file', bigArgs);
  assert.strictEqual(bigHit.hit, false, 'oversized result was cached');
  const smallArgs = { path: 'small.txt' };
  await setCachedToolResult('view_file', smallArgs, 'small result');
  const smallHit = await getCachedToolResult('view_file', smallArgs);
  assert.strictEqual(smallHit.hit, true, 'small result was not cached');
  assert.strictEqual(smallHit.result, 'small result');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\ntest-r2-memory: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
}
console.log(`test-r2-memory: all ${String(checks)} checks passed`);
