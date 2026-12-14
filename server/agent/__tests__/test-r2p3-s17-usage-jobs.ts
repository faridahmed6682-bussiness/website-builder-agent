// Audit round 2, pass 3, slice 17 — usage / jobs / lessons / plan files.
// M1 (markdown/bracket/colon wrappers in PARTS file lists), L1 (boot
// resume fail-open when the job record is absent), L2 (serialiseChat-
// WithinBudget 500-slice summaryUpTo drift), L3 (load cap drops live
// queued jobs; queued+cancelRequested runs), L4 (empty/whitespace/
// oversized job-row fields), L5 (lessons seed write race), L6 (tasks.md
// Unassigned duplicates), L7 (rolling summary trusts disk types).
// Run: npx tsx server/agent/__tests__/test-r2p3-s17-usage-jobs.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p3-s17-test-'));
fs.mkdirSync(path.join(tmpRoot, 'data', 'chats'), { recursive: true });
fs.mkdirSync(path.join(tmpRoot, 'data', 'turn-checkpoints'), { recursive: true });
fs.mkdirSync(path.join(tmpRoot, 'projects'), { recursive: true });
process.chdir(tmpRoot);
for (const k of ['GEMINI_API_KEYS', 'GROQ_API_KEYS', 'OPENROUTER_API_KEYS', 'FIREBASE_SERVICE_ACCOUNT_JSON', 'AGENT_FIRESTORE_UID', 'BROWSER_WORKER_URL', 'BROWSER_WORKER_KEY']) {
  process.env[k] = '';
}
process.env.NODE_ENV = 'test';
process.env.NEXUS_TURN_CHECKPOINTS_DIR = path.join(tmpRoot, 'data', 'turn-checkpoints');

const { normalizePlanFile, parsePlanParts, buildPlanFiles } = await import('../planFile.ts');
const { serialiseChatWithinBudget } = await import('../memory.ts');
const { ensureRollingSummary, summaryTurn } = await import('../historyWindow.ts');
const { readLessons, recordLesson } = await import('../lessons.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks++;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

function seedChat(sessionId: string, messages: unknown, extra: Record<string, unknown> = {}): void {
  fs.writeFileSync(
    path.join(tmpRoot, 'data', 'chats', `${sessionId}.json`),
    JSON.stringify({ id: sessionId, title: 't', createdAt: 1, updatedAt: 1, messages, ...extra }),
    'utf-8',
  );
}

// --- M1: markdown/bracket/colon wrappers stripped --------------------------
await check('M1: PARTS lists strip **bold**, [brackets], {braces} and trailing colon', () => {
  const plan = [
    'ARCHITECTURE: Shop.',
    'FILE OPERATIONS: Write src/App.tsx and src/main.tsx.',
    'PARTS:',
    '1. Shell — files: **src/App.tsx**, **src/main.tsx**',
    '2. Bracketed — files: [src/App.tsx, src/main.tsx]',
    '3. Colon — files: src/App.tsx:',
    '4. Braced — files: {src/main.tsx}',
  ].join('\n');
  const parts = parsePlanParts(plan, 'sess1');
  assert.deepStrictEqual(parts[0]?.files, ['src/App.tsx', 'src/main.tsx']);
  assert.deepStrictEqual(parts[1]?.files, ['src/App.tsx', 'src/main.tsx']);
  assert.deepStrictEqual(parts[2]?.files, ['src/App.tsx']);
  assert.deepStrictEqual(parts[3]?.files, ['src/main.tsx']);
  assert.strictEqual(normalizePlanFile('**src/App.tsx**', 'sess1'), 'src/App.tsx');
  assert.strictEqual(normalizePlanFile('[src/App.tsx]', 'sess1'), 'src/App.tsx');
  assert.strictEqual(normalizePlanFile('src/App.tsx:', 'sess1'), 'src/App.tsx');
  const built = buildPlanFiles('shop', plan, 'sess1');
  assert.ok(!built.tasksMd.includes('**src'), `tasks.md must not carry wrapped entries:\n${built.tasksMd}`);
  assert.ok(!built.tasksMd.includes('[src'), `tasks.md must not carry bracketed entries:\n${built.tasksMd}`);
});

// --- L6: Unassigned dedupes on session-target key, case-insensitively ------
await check('L6: Unassigned files does not duplicate part files under another spelling', () => {
  const plan = [
    'ARCHITECTURE: Shop.',
    'FILE OPERATIONS: Write projects/sess1/src/App.tsx and src/extra.tsx.',
    'PARTS:',
    '1. Shell — files: src/app.tsx',
  ].join('\n');
  const built = buildPlanFiles('shop', plan, 'sess1');
  assert.ok(!built.tasksMd.includes('## Unassigned files') || !built.tasksMd.split('## Unassigned files')[1]?.includes('App.tsx'),
    `same file must not reappear as unassigned:\n${built.tasksMd}`);
  assert.match(built.tasksMd, /src\/extra\.tsx/, 'genuinely unassigned file still listed');
});

// --- L2: serialiseChatWithinBudget shifts summaryUpTo ----------------------
await check('L2: 500-slice in serialiseChatWithinBudget subtracts from summaryUpTo', () => {
  const messages = Array.from({ length: 520 }, (_, i) => ({ role: i % 2 ? 'model' : 'user', text: `m${String(i)}`, at: i }));
  const chat = {
    id: 'sess-l2', title: 't', createdAt: 1, updatedAt: 1,
    messages, summary: 'old', summaryUpTo: 400,
  } as Parameters<typeof serialiseChatWithinBudget>[0];
  const { serialised } = serialiseChatWithinBudget(chat);
  assert.strictEqual(chat.messages.length, 500);
  assert.strictEqual(chat.summaryUpTo, 380, `summaryUpTo must shift by the 20 dropped, got ${String(chat.summaryUpTo)}`);
  assert.strictEqual((JSON.parse(serialised) as { summaryUpTo?: number }).summaryUpTo, 380);
  const floored = {
    id: 'sess-l2b', title: 't', createdAt: 1, updatedAt: 1,
    messages: Array.from({ length: 600 }, (_, i) => ({ role: 'user', text: `x${String(i)}`, at: i })),
    summary: 'old', summaryUpTo: 10,
  } as Parameters<typeof serialiseChatWithinBudget>[0];
  serialiseChatWithinBudget(floored);
  assert.strictEqual(floored.summaryUpTo, 0, 'summaryUpTo floors at 0');
});

// --- L7: corrupt summary/summaryUpTo/messages degrade, never crash ---------
await check('L7: non-string summary / non-number summaryUpTo / non-array messages fail soft', async () => {
  const msgs = Array.from({ length: 60 }, (_, i) => ({ role: i % 2 ? 'model' : 'user', text: `turn ${String(i)}`, at: i }));
  seedChat('sess-l7', msgs, { summary: { evil: true }, summaryUpTo: '999' });
  let calls = 0;
  const state = await ensureRollingSummary('sess-l7', async () => { calls++; return 'fresh summary'; });
  assert.strictEqual(typeof state.summary, 'string', 'summary returned to the turn must be a string');
  assert.strictEqual(state.summary, 'fresh summary', 'corrupt summaryUpTo must not freeze refresh');
  assert.strictEqual(calls, 1);
  assert.doesNotThrow(() => summaryTurn(state.summary));

  seedChat('sess-l7b', 'not-an-array', { summary: 42, summaryUpTo: { x: 1 } });
  const empty = await ensureRollingSummary('sess-l7b', async () => 'unused');
  assert.strictEqual(empty.summary, '');
  assert.strictEqual(empty.coversBeyondWindow, false);
});

await check('L7: ensureRollingSummary call site has a .catch like its sibling reads', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, '..', 'apiOrchestrator.ts'), 'utf-8');
  assert.match(src, /ensureRollingSummary\(sessionId, undefined, usageLedger(?:, \{[^}]*\})?\)\.catch\(/, // owner-scope opts arg added post-pin
    'pre-loop Promise.all must not reject on a summary failure');
});

// --- L5: lessons seed write cannot overwrite a recorded lesson -------------
await check('L5: seed write is exclusive (wx) and a concurrent record survives first boot', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, '..', 'lessons.ts'), 'utf-8');
  assert.match(src, /flag:\s*'wx'/, 'seed write must fail if the file appeared meanwhile');
  await Promise.all([
    readLessons(),
    recordLesson('first boot error xyz', 'first boot fix xyz'),
    readLessons(),
  ]);
  const text = fs.readFileSync(path.join(tmpRoot, 'data', 'lessons.md'), 'utf-8');
  assert.ok(text.includes('first boot error xyz'), 'recorded lesson must survive concurrent seed writes');
});

// --- Seed jobs.json: L3 oversized live set + L4 malformed fields -----------
const now = Date.now();
const liveRows: unknown[] = Array.from({ length: 55 }, (_, i) => ({
  id: `job_live_${String(i)}`, prompt: `live job ${String(i)}`, sessionId: `sess-live-${String(i)}`,
  status: 'queued', createdAt: now - i,
}));
liveRows[0] = {
  id: 'job_live_0', prompt: 'cancel-flagged queued job', sessionId: 'sess-live-0',
  status: 'queued', cancelRequested: true, createdAt: now,
};
liveRows[1] = {
  id: 'job_live_1', prompt: 'empty owner fields', sessionId: 'sess-live-1',
  status: 'queued', pairingId: '', googleSub: '   ', createdAt: now - 1,
};
liveRows[2] = {
  id: 'job_live_2', prompt: 'huge files list', sessionId: 'sess-live-2', status: 'queued', createdAt: now - 2,
  filesChanged: Array.from({ length: 5000 }, (_, i) => `src/file-${String(i)}-${'x'.repeat(600)}.tsx`),
};
const badRows: unknown[] = [
  { id: 'job_ws_prompt', prompt: '   ', sessionId: 'sess-ws', status: 'queued', createdAt: now },
  { id: 'job_ws_session', prompt: 'ok', sessionId: '  ', status: 'queued', createdAt: now },
  { id: 'job_huge_prompt', prompt: 'x'.repeat(20000), sessionId: 'sess-huge', status: 'queued', createdAt: now },
];
fs.writeFileSync(path.join(tmpRoot, 'data', 'jobs.json'), JSON.stringify([...liveRows, ...badRows]), 'utf-8');

const { listJobs } = await import('../jobs.ts');

await check('L3: load cap never drops live rows; queued+cancelRequested fails at load', async () => {
  const listed = await listJobs();
  const ids = listed.map((j) => j.id);
  for (let i = 0; i < 55; i++) {
    assert.ok(ids.includes(`job_live_${String(i)}`), `live job ${String(i)} must survive the load cap`);
  }
  const cancelled = listed.find((j) => j.id === 'job_live_0');
  assert.strictEqual(cancelled?.status, 'failed', 'a queued job with cancelRequested must not run');
});

await check('L4: whitespace/oversized rows dropped; empty owner fields repaired to null; filesChanged capped', async () => {
  const listed = await listJobs();
  const ids = listed.map((j) => j.id);
  assert.ok(!ids.includes('job_ws_prompt'), 'whitespace-only prompt row dropped');
  assert.ok(!ids.includes('job_ws_session'), 'whitespace-only sessionId row dropped');
  assert.ok(!ids.includes('job_huge_prompt'), 'oversized prompt row dropped, not truncated silently');
  const emptyOwner = listed.find((j) => j.id === 'job_live_1');
  assert.strictEqual(emptyOwner?.pairingId, null, "empty-string pairingId must become null (legacy), not invisible ''");
  assert.strictEqual(emptyOwner?.googleSub, null, 'whitespace googleSub must become null');
  const huge = listed.find((j) => j.id === 'job_live_2');
  assert.ok((huge?.filesChanged?.length ?? Infinity) <= 500, `filesChanged count capped, got ${String(huge?.filesChanged?.length)}`);
  assert.ok((huge?.filesChanged ?? []).every((f) => f.length <= 512), 'filesChanged entries capped');
  const backups = fs.readdirSync(path.join(tmpRoot, 'data')).filter((f) => f.startsWith('jobs.json.corrupt-'));
  assert.ok(backups.length >= 1, 'dropped rows preserved to corrupt backup');
});

// --- L1: absent job record fails closed at boot resume ---------------------
await check('L1: checkpoint whose job is absent is marked interrupted, never auto-resumed', async () => {
  const { resumeInterruptedChatTurns } = await import('../apiOrchestrator.ts');
  const { loadTurnCheckpoint } = await import('../turnState.ts');
  const cp = {
    turnId: 'turn_l1_absent', sessionId: 'sess-l1-absent', jobId: 'job_missing_entirely',
    ownerKey: 'legacy', mode: 'coding', prompt: 'Build the cancelled thing', status: 'running',
    startedAt: now - 60_000, updatedAt: now - 30_000,
    actionSteps: [], activityLogs: [], actionLog: '', modifiedFiles: [], committedText: '',
    teamStatuses: [], pendingQuestion: null, failedApis: [], doneFiles: [], pendingFiles: [], failedFiles: [],
    checkpoint: {
      roundsCompleted: 1, mutatedFiles: [], didMutateFiles: false, calledAnyTool: false, planCompleted: false,
      skillsRead: [], repairRounds: 0, repairOutputTokens: 0, turnStartedAtMs: now - 60_000,
      verificationDone: false, continuationNudges: 0, reviewed: false,
    },
  };
  fs.writeFileSync(path.join(tmpRoot, 'data', 'turn-checkpoints', 'sess-l1-absent.json'), JSON.stringify(cp), 'utf-8');
  const resumed = await resumeInterruptedChatTurns();
  assert.strictEqual(resumed, 0, 'a job-owned checkpoint with no job record must fail closed');
  const after = await loadTurnCheckpoint('sess-l1-absent');
  assert.strictEqual(after?.status, 'error', 'absent-job checkpoint marked interrupted for explicit resume');
});

if (failures.length > 0) {
  console.error(`test-r2p3-s17-usage-jobs: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  console.error(`  (temp cwd left at ${tmpRoot} for inspection)`);
  process.exit(1);
}
console.log(`test-r2p3-s17-usage-jobs: all ${String(checks)} checks passed`);
