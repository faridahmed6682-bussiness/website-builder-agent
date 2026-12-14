// Token-optimization proof test — verifies all 5 tool-calling token optimizations:
//  1. Domain-scoped selectTurnTools while preserving CORE_TOOL_NAMES === 102
//  2. Capped tool outputs (view_file default 160-line cap, grep_search cap, read_multiple_files budget split)
//  3. Parallel safe read-only batch execution + cross-round read/skill caching with mutation invalidation
//  4. Condensing bulky older assistant/model replies in rolling window
//  5. Prompt-prefix order stability + instruction alignment
//
// Run: npx tsx server/agent/__tests__/test-token-optimizations.ts
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI, GenerateContentResponse } from '@google/genai';

process.env.NODE_ENV = 'test';
delete process.env.GEMINI_API_KEY;
delete process.env.GEMINI_API_KEYS;
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-token-opt-'));
await fs.mkdir(path.join(tmpDir, 'projects', 's1'), { recursive: true });
await fs.mkdir(path.join(tmpDir, 'data', 'chats'), { recursive: true });
process.chdir(tmpDir);

const {
  serverTools,
  CORE_TOOL_NAMES,
  filterCoreTools,
  selectTurnTools,
  executeServerTool,
} = await import('../geminiService.ts');
const {
  createInTurnReadCache,
  convertToOpenAIMessages,
  runGeminiAgentLoop,
  paceAndTrackKeyRound,
} = await import('../apiOrchestrator.ts');
const {
  prepareGeminiHistoryAndLastMessage,
  getNexusSystemInstruction,
} = await import('../websiteDeployer.ts');

const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

await check('1. selectTurnTools narrows tool sets per mode/intent while keeping filterCoreTools at 102', () => {
  // Pass3 C16-M5/F9 (annotated pin): CORE registry is 102, but
  // generate_image is owner-only and withheld while the shared
  // FreeLLM backend is unconfigured (no FREE_LLM_API_* in this test
  // env) — owner set is 101 unconfigured, full 102 configured.
  delete process.env.FREE_LLM_API_KEY;
  delete process.env.FREE_LLM_API_URL;
  const allCore = filterCoreTools(serverTools, null);
  assert.strictEqual(CORE_TOOL_NAMES.size, 102);
  assert.strictEqual(allCore.length, 101);
  assert.ok(!allCore.some((t) => t.name === 'generate_image'), 'unconfigured: generate_image withheld');
  process.env.FREE_LLM_API_KEY = 'test-dummy-key';
  process.env.FREE_LLM_API_URL = 'https://llm.invalid';
  try {
    assert.strictEqual(filterCoreTools(serverTools, null).length, 102, 'configured owner set is the full 102');
  } finally {
    delete process.env.FREE_LLM_API_KEY;
    delete process.env.FREE_LLM_API_URL;
  }

  const browserTools = selectTurnTools(serverTools, { mode: 'general', prompt: 'open page', browserWork: true });
  assert.ok(browserTools.length > 10 && browserTools.length <= 28, `browserWork should be compact, got ${String(browserTools.length)}`);
  assert.ok(browserTools.some((t) => t.name === 'browser_goto'));
  assert.ok(!browserTools.some((t) => t.name === 'write_to_file'));

  const imageTools = selectTurnTools(serverTools, { mode: 'image', prompt: 'draw a logo' });
  assert.ok(imageTools.length <= 20, `image mode should be compact, got ${String(imageTools.length)}`);
  // Unconfigured backend: generate_image withheld (C16-M5), the free
  // Pollinations tool is the image lane that remains.
  assert.ok(!imageTools.some((t) => t.name === 'generate_image'));
  assert.ok(imageTools.some((t) => t.name === 'generate_image_pollinations'));

  const searchTools = selectTurnTools(serverTools, { mode: 'search', prompt: 'latest js news' });
  assert.ok(searchTools.length <= 20, `search mode should be compact, got ${String(searchTools.length)}`);
  assert.ok(searchTools.some((t) => t.name === 'web_search'));

  const codingTools = selectTurnTools(serverTools, { mode: 'general', prompt: 'build a landing page', isBuildOrAction: true });
  assert.ok(codingTools.length >= 35 && codingTools.length <= 65, `coding build tools should be scoped, got ${String(codingTools.length)}`);
  assert.ok(codingTools.some((t) => t.name === 'write_to_file'));
  assert.ok(!codingTools.some((t) => t.name === 'gmail_send'));

  const chatTools = selectTurnTools(serverTools, { mode: 'general', prompt: 'hello how are you' });
  assert.ok(chatTools.length <= 15, `plain general chat tools should be minimal, got ${String(chatTools.length)}`);

  // Stability check: identical order on repeat call (prefix cache invariant)
  const codingAgain = selectTurnTools(serverTools, { mode: 'general', prompt: 'build a landing page', isBuildOrAction: true });
  assert.deepStrictEqual(codingAgain.map((t) => t.name), codingTools.map((t) => t.name));
});

await check('2. view_file caps un-ranged large files to 160 lines and honours explicit ranges', async () => {
  const lines = Array.from({ length: 320 }, (_, i) => `const line_${String(i + 1)} = ${String(i + 1)};`).join('\n');
  await fs.writeFile(path.join(tmpDir, 'projects', 's1', 'big.ts'), lines, 'utf-8');

  const unRanged = String(await executeServerTool('view_file', { AbsolutePath: 'projects/s1/big.ts' }, undefined, { sessionId: 's1' }));
  assert.ok(unRanged.includes('Total Lines: 320'), 'should report totalLines 320');
  assert.ok(unRanged.includes('Showing lines 1 to 160'), 'cap keeps lines 1 to 160');
  assert.ok(unRanged.includes('line_160'), 'cap includes line 160');
  assert.ok(!unRanged.includes('line_161'), 'cap omits lines beyond 160');
  assert.ok(unRanged.includes('160 more lines'), 'cap prints continuation hint');

  const ranged = String(await executeServerTool('view_file', { AbsolutePath: 'projects/s1/big.ts', StartLine: 200, EndLine: 210 }, undefined, { sessionId: 's1' }));
  assert.ok(ranged.includes('Showing lines 200 to 210'));
  assert.ok(ranged.includes('line_205'));
});

await check('2b. grep_search caps matches at 30 and long lines at 160 chars', async () => {
  const longPad = 'x'.repeat(300);
  const bigMatchFile = Array.from({ length: 50 }, (_, i) => `MATCH_TOKEN_${String(i)} ${longPad}`).join('\n');
  await fs.writeFile(path.join(tmpDir, 'projects', 's1', 'matches.txt'), bigMatchFile, 'utf-8');

  const res = await executeServerTool('grep_search', { Pattern: 'MATCH_TOKEN_', SearchPath: 'projects/s1' }, undefined, { sessionId: 's1' }) as Record<string, unknown>;
  assert.strictEqual(res.count, 30);
  const matches = res.matches as string[];
  assert.strictEqual(matches.length, 30);
  assert.ok(matches[0].length <= 165, `matched line should be <=165 chars, got ${String(matches[0].length)}`);
});

await check('2c. read_multiple_files splits compact budget across files', async () => {
  const chunk = 'A'.repeat(2500);
  await fs.writeFile(path.join(tmpDir, 'projects', 's1', 'a.txt'), chunk, 'utf-8');
  await fs.writeFile(path.join(tmpDir, 'projects', 's1', 'b.txt'), chunk, 'utf-8');

  const res = await executeServerTool('read_multiple_files', { FilePaths: ['projects/s1/a.txt', 'projects/s1/b.txt'] }, undefined, { sessionId: 's1' }) as Record<string, unknown>;
  const files = res.files as Array<{ content?: string }>;
  assert.strictEqual(files.length, 2);
  assert.ok((files[0].content || '').length <= 1150, `each file split budget should be ~1100, got ${String((files[0].content || '').length)}`);
});

await check('3. Condensing bulky older assistant/model turns beyond the last 6 messages', () => {
  const longReply = 'Old implementation code dump: ' + 'B'.repeat(1600);
  const recentReply = 'Recent implementation details: ' + 'C'.repeat(1600);
  const history = [
    { role: 'user', parts: [{ text: 'Turn 1 user' }] },
    { role: 'model', parts: [{ text: longReply }] },
    { role: 'user', parts: [{ text: 'Turn 2 user' }] },
    { role: 'model', parts: [{ text: 'Short ack' }] },
    { role: 'user', parts: [{ text: 'Turn 3 user' }] },
    { role: 'model', parts: [{ text: 'Short ack 2' }] },
    { role: 'user', parts: [{ text: 'Turn 4 user' }] },
    { role: 'model', parts: [{ text: recentReply }] },
    { role: 'user', parts: [{ text: 'Turn 5 latest prompt' }] },
  ];

  const geminiPrepared = prepareGeminiHistoryAndLastMessage(history);
  const oldModelText = geminiPrepared.history[1].parts[0].text;
  assert.ok(oldModelText.includes('older reply condensed'), 'older long model turn must be condensed');
  assert.ok(oldModelText.length < 900, `condensed reply must be compact, got ${String(oldModelText.length)}`);
  const recentModelText = geminiPrepared.history[7].parts[0].text;
  assert.strictEqual(recentModelText, recentReply, 'recent model turn inside last 6 messages must stay intact');

  const openAiPrepared = convertToOpenAIMessages(history, 'general');
  // index 0 is system prompt; index 2 is turn 1 assistant reply
  const oldOa = String(openAiPrepared[2].content || '');
  assert.ok(oldOa.includes('older reply condensed'), 'OpenAI older assistant turn must be condensed');
  const recentOa = String(openAiPrepared[8].content || '');
  assert.strictEqual(recentOa, recentReply, 'OpenAI recent assistant turn must stay intact');
});

await check('4. createInTurnReadCache caches skills & unchanged reads, invalidates mutated targets', () => {
  const cache = createInTurnReadCache('s1');
  cache.set('read_skill', { SkillName: 'frontend-design' }, { skill: 'frontend-design', instructions: 'Follow guidelines.' });
  cache.set('view_file', { AbsolutePath: 'projects/s1/a.txt' }, { path: 'projects/s1/a.txt', content: 'hello' });
  cache.set('view_file', { filePath: 'projects/s1/b.txt' }, { path: 'projects/s1/b.txt', content: 'world' });
  cache.set('list_dir', { DirectoryPath: 'projects/s1' }, { items: [] });

  assert.ok(cache.get('read_skill', { SkillName: 'frontend-design' })?.cachedFromEarlierRound);
  assert.strictEqual(cache.get('read_skill', { SkillName: 'list' }), null, 'list should not be cached');
  // Canonicalization: AbsolutePath and filePath match the same file
  assert.ok(cache.get('view_file', { filePath: 'projects/s1/a.txt' })?.cachedFromEarlierRound);

  // Failed calls are not cached
  cache.set('view_file', { AbsolutePath: 'projects/s1/missing.txt' }, { error: 'ENOENT' });
  assert.strictEqual(cache.get('view_file', { AbsolutePath: 'projects/s1/missing.txt' }), null);

  // Mutating a.txt invalidates a.txt and list_dir('projects/s1'), keeps b.txt and read_skill
  cache.noteMutation('write_to_file', { success: true, path: '/projects/s1/a.txt' }, { TargetFile: 'projects/s1/a.txt', CodeContent: 'updated' });
  assert.strictEqual(cache.get('view_file', { AbsolutePath: 'projects/s1/a.txt' }), null, 'mutated file cache must invalidate');
  assert.strictEqual(cache.get('list_dir', { DirectoryPath: 'projects/s1' }), null, 'parent dir list_dir cache must invalidate');
  assert.ok(cache.get('view_file', { AbsolutePath: 'projects/s1/b.txt' })?.cachedFromEarlierRound, 'unrelated file stays cached');
  assert.ok(cache.get('read_skill', { SkillName: 'frontend-design' })?.cachedFromEarlierRound, 'skill stays cached after file write');
});

await check('5. runGeminiAgentLoop caches duplicate reads across rounds & saves tokens without breaking plan-first', async () => {
  await fs.writeFile(path.join(tmpDir, 'projects', 's1', 'c.txt'), 'C'.repeat(400), 'utf-8');
  const sentPayloads: string[] = [];
  let round = 0;

  const chunkWithParts = (parts: Array<Record<string, unknown>>): GenerateContentResponse => {
    const c = new GenerateContentResponse();
    (c as unknown as { candidates: unknown }).candidates = [{ content: { role: 'model', parts } }];
    return c;
  };

  const fakeChat = {
    sendMessageStream(params: { message?: unknown }): Promise<AsyncGenerator<GenerateContentResponse>> {
      sentPayloads.push(typeof params.message === 'string' ? params.message : JSON.stringify(params.message));
      const r = round++;
      const c = r === 0
        ? chunkWithParts([
            { functionCall: { name: 'read_skill', args: { SkillName: 'frontend-design' } } },
            { functionCall: { name: 'view_file', args: { AbsolutePath: 'projects/s1/c.txt' } } },
          ])
        : r === 1
          ? chunkWithParts([
              { functionCall: { name: 'read_skill', args: { SkillName: 'frontend-design' } } },
              { functionCall: { name: 'view_file', args: { AbsolutePath: 'projects/s1/c.txt' } } },
            ])
          : chunkWithParts([{ text: 'All checks done cleanly.' }]);
      async function* gen(): AsyncGenerator<GenerateContentResponse> {
        await Promise.resolve();
        yield c;
      }
      return Promise.resolve(gen());
    },
  };
  const fakeClient = Object.assign(new GoogleGenAI({ apiKey: 'fake-key' }), {
    chats: { create: () => fakeChat },
  });

  const out = await runGeminiAgentLoop(
    fakeClient,
    'gemini-2.5-flash',
    'general',
    { sessionId: 's1' },
    [],
    'explain what is inside c.txt',
    'explain what is inside c.txt',
    () => {},
    { sessionId: 's1' },
    undefined,
    true,
  );
  assert.ok(out.includes('All checks done cleanly.'));
  assert.strictEqual(sentPayloads.length, 3);
  // Round 2 (sentPayloads[2]) carries the cached responses — much smaller than Round 1 (sentPayloads[1])!
  assert.ok(sentPayloads[2].includes('cachedFromEarlierRound'), 'round 2 must serve cross-round cached responses');
  assert.ok(sentPayloads[2].length < sentPayloads[1].length, `cached round payload (${String(sentPayloads[2].length)}) must be smaller than initial read (${String(sentPayloads[1].length)})`);
});

await check('6. System instruction includes TOKEN & BATCH DISCIPLINE and 2400 char discipline', () => {
  const sys = getNexusSystemInstruction('general', { sessionId: 's1' });
  assert.ok(sys.includes('TOKEN & BATCH DISCIPLINE'));
  assert.ok(sys.includes('~2400 characters'));
});

await check('7. paceAndTrackKeyRound adds zero artificial wait under normal RPM load across rounds', async () => {
  const customKey = {
    id: `latency-test-key-${String(Date.now())}`,
    name: 'Test Custom Key',
    provider: 'gemini' as const,
    apiKey: 'fake-key',
    model: 'gemini-2.5-flash',
    isActive: true,
    rpmLimit: 30,
    status: 'healthy' as const,
  };
  const start = Date.now();
  await paceAndTrackKeyRound(customKey, 0);
  await paceAndTrackKeyRound(customKey, 1);
  await paceAndTrackKeyRound(customKey, 2);
  await paceAndTrackKeyRound(customKey, 3);
  const elapsedMs = Date.now() - start;
  assert.ok(elapsedMs < 150, `expected 4 low-load rounds to finish in <150ms, took ${String(elapsedMs)}ms`);
});

await fs.rm(tmpDir, { recursive: true, force: true });

if (failures.length > 0) {
  console.error(`\ntest-token-optimizations: ${String(failures.length)} failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log('\ntest-token-optimizations: all checks passed');
