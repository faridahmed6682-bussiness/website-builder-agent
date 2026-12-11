// Audit round 2, pass 2, slice 17 — usage / jobs / lessons / plan files.
// H1 (cancelled/finished job checkpoint resurrected on boot), M1 (500-cap
// summaryUpTo drift), M2 (planFile vs parallelBuild divergence), L1
// (lessons unreadable rename), L2 (jobs save-failure divergence), L3
// (disk-row validation), L4 (summary usage + failure backoff), L5
// (unclamped usage numerics), L6 (per-pairing live-job quota), L7
// (silent prompt truncation).
// Run: npx tsx server/agent/__tests__/test-r2p2-s17-usage-jobs.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p2-s17-test-'));
fs.mkdirSync(path.join(tmpRoot, 'data', 'chats'), { recursive: true });
fs.mkdirSync(path.join(tmpRoot, 'data', 'turn-checkpoints'), { recursive: true });
fs.mkdirSync(path.join(tmpRoot, 'projects'), { recursive: true });
process.chdir(tmpRoot);
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
process.env.NEXUS_TURN_CHECKPOINTS_DIR = path.join(tmpRoot, 'data', 'turn-checkpoints');

const { extractPlanFiles, parsePlanParts, buildPlanFiles } = await import('../planFile.ts');
const { newTurnUsage, addLlmStep, usageTotals, agentUsageSummary } = await import('../usage.ts');
const { saveChatTurn, loadChat } = await import('../memory.ts');
const { ensureRollingSummary } = await import('../historyWindow.ts');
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

function seedChat(sessionId: string, messages: unknown[], extra: Record<string, unknown> = {}): void {
  fs.writeFileSync(
    path.join(tmpRoot, 'data', 'chats', `${sessionId}.json`),
    JSON.stringify({ id: sessionId, title: 't', createdAt: 1, updatedAt: 1, messages, ...extra }),
    'utf-8',
  );
}

// --- M2: plan extraction / PARTS parsing matches parallelBuild -----------
await check('M2: extractPlanFiles sees jsx/svg/md/bare assets + case-variant scaffold', () => {
  const plan = [
    'ARCHITECTURE: Shop.',
    'FILE OPERATIONS: Write src/App.jsx, src/logo.svg, README.md, products.html, shop.js, Package.json and Index.html.',
  ].join('\n');
  const files = extractPlanFiles(plan, 'sess1');
  for (const f of ['src/App.jsx', 'src/logo.svg', 'README.md', 'products.html', 'shop.js', 'projects/sess1/package.json', 'index.html']) {
    assert.ok(files.includes(f), `expected ${f} in ${JSON.stringify(files)}`);
  }
  const built = buildPlanFiles('shop', plan, 'sess1');
  assert.match(built.tasksMd, /src\/App\.jsx/);
  assert.strictEqual(built.sanity.ok, true, `clean plan must pass sanity: ${JSON.stringify(built.sanity.issues)}`);
  const onlyJsx = buildPlanFiles('x', 'ARCHITECTURE: a\nFILE OPERATIONS: src/Only.jsx\n', 'sess1');
  assert.strictEqual(onlyJsx.sanity.ok, true, 'a plan naming only a .jsx file names a file');
});

await check('M2: parsePlanParts handles trailing punctuation, and, semicolons, parentheticals', () => {
  const plan = [
    'ARCHITECTURE: Shop.',
    'FILE OPERATIONS: x',
    'PARTS:',
    '1. Shell — files: src/App.tsx, src/main.tsx.',
    '2. Pages — files: products.html and shop.js; src/logo.svg (logo)',
  ].join('\n');
  const parts = parsePlanParts(plan, 'sess1');
  assert.deepStrictEqual(parts[0]?.files, ['src/App.tsx', 'src/main.tsx']);
  assert.deepStrictEqual(parts[1]?.files, ['products.html', 'shop.js', 'src/logo.svg']);
});

// --- L5: usage numerics clamped -------------------------------------------
await check('L5: Infinity/negative provider numerics cannot poison totals', () => {
  const u = newTurnUsage('s-l5');
  addLlmStep(u, { kind: 'llm', model: 'm', tier: 2, promptTokens: Infinity, completionTokens: -5, cachedTokens: NaN, estimated: false });
  addLlmStep(u, { kind: 'llm', model: 'm', tier: 1, promptTokens: 100, completionTokens: 20, estimated: false });
  const t = usageTotals(u);
  assert.strictEqual(t.promptTokens, 100);
  assert.strictEqual(t.completionTokens, 20);
  assert.strictEqual(t.cachedTokens, 0);
  assert.ok(Number.isFinite(t.totalTokens) && t.totalTokens >= 0);
  assert.strictEqual(JSON.parse(JSON.stringify(t)).promptTokens, 100, 'persisted form must not turn Infinity into null');
});

// --- M1: 500-message cap shifts summaryUpTo --------------------------------
await check('M1: 500-cap drop subtracts from summaryUpTo', async () => {
  const msgs = Array.from({ length: 500 }, (_, i) => ({ role: i % 2 ? 'model' : 'user', text: `m${String(i)}`, at: i }));
  seedChat('sess-m1', msgs, { summary: 'old summary', summaryUpTo: 400 });
  await saveChatTurn('sess-m1', 'brand new question', 'brand new answer');
  const chat = await loadChat('sess-m1');
  assert.strictEqual(chat?.messages.length, 500);
  assert.strictEqual(chat?.summaryUpTo, 398, `summaryUpTo must shift down by the 2 dropped, got ${String(chat?.summaryUpTo)}`);
});

// --- L4: summary step recorded + failure backoff ----------------------------
await check('L4: rolling summary records a usage step; failures back off', async () => {
  const msgs = Array.from({ length: 60 }, (_, i) => ({ role: i % 2 ? 'model' : 'user', text: `turn text ${String(i)}`, at: i }));
  seedChat('sess-l4', msgs);
  const ledger = newTurnUsage('sess-l4');
  let calls = 0;
  const state = await ensureRollingSummary('sess-l4', async () => { calls++; return 'condensed summary'; }, ledger);
  assert.strictEqual(state.refreshed, true);
  assert.strictEqual(calls, 1);
  assert.strictEqual(ledger.steps.length, 1, 'summary model call must be recorded in the turn ledger');
  assert.match(ledger.steps[0]?.note ?? '', /summary/i);
  assert.ok((ledger.steps[0]?.promptTokens ?? 0) > 0, 'estimated prompt tokens recorded');

  seedChat('sess-l4-fail', msgs);
  let failCalls = 0;
  const failing = async (): Promise<string> => { failCalls++; throw new Error('cheap chain down'); };
  await ensureRollingSummary('sess-l4-fail', failing);
  await ensureRollingSummary('sess-l4-fail', failing);
  assert.strictEqual(failCalls, 1, 'a failing summarizer must not be retried on the very next turn');
});

// --- L1: unreadable lessons file stays in place ----------------------------
await check('L1: unreadable lessons file is left in place; record refuses to overwrite it', async () => {
  const lessonsDir = path.join(tmpRoot, 'data', 'lessons.md');
  fs.mkdirSync(lessonsDir, { recursive: true });
  fs.writeFileSync(path.join(lessonsDir, 'KEEP.txt'), 'real learned lessons\n');
  const text = await readLessons();
  assert.match(text, /Lessons — mistakes/);
  assert.ok(fs.existsSync(path.join(lessonsDir, 'KEEP.txt')), 'live lessons must stay in service, not be renamed away');
  await assert.rejects(() => recordLesson('some error', 'some fix'), 'record must fail rather than overwrite unreadable lessons with seed');
  assert.ok(fs.existsSync(path.join(lessonsDir, 'KEEP.txt')), 'record must not destroy the unreadable lessons');
  fs.rmSync(lessonsDir, { recursive: true, force: true });
});

// --- Seed jobs.json (L3 malformed rows + H1 terminal jobs) + usage rows ---
const now = Date.now();
const jobRows: unknown[] = [
  { id: 'job_cancelled', prompt: 'build cancelled thing', sessionId: 'sess-h1-cancel', status: 'failed', cancelRequested: true, error: 'Cancelled by the user.', createdAt: now, finishedAt: now },
  { id: 'job_done', prompt: 'build done thing', sessionId: 'sess-h1-done', status: 'done', createdAt: now - 1, finishedAt: now },
  { id: 'job_no_prompt', status: 'queued', createdAt: now - 2 },
  { id: 'job_no_session', prompt: 'x', status: 'queued', createdAt: now - 3 },
  { id: 'job_done', prompt: 'duplicate id row', sessionId: 'sess-dup', status: 'queued', createdAt: now - 4 },
  {
    id: 'job_malformed_fields', prompt: 'ok', sessionId: 'sess-mal', status: 'done', createdAt: now - 5,
    startedAt: 'soon', finishedAt: { x: 1 }, summary: { evil: true }, filesChanged: 'src/App.tsx',
    tokenUsage: { promptTokens: -3, completionTokens: Infinity, byAgent: { coder: null, main: { promptTokens: 'x', completionTokens: 5 } } },
  },
  ...Array.from({ length: 60 }, (_, i) => ({
    id: `job_old_${String(i)}`, prompt: 'old', sessionId: `sess-old-${String(i)}`, status: 'done', createdAt: now - 1000 - i, finishedAt: now - 900 - i,
  })),
];
fs.writeFileSync(path.join(tmpRoot, 'data', 'jobs.json'), JSON.stringify(jobRows), 'utf-8');
fs.writeFileSync(path.join(tmpRoot, 'data', 'agent-usage.json'), JSON.stringify([{
  sessionId: 'sess-l3', owner: 'legacy', startedAt: { evil: true }, endedAt: 'later',
  requests: 1, promptTokens: 10, completionTokens: 5, totalTokens: 15, estimated: 'yes', toolCalls: 0, directServed: 1,
  steps: [{ agent: 'main', kind: { evil: true }, model: { evil: true }, provider: 42, keyName: ['x'], note: { evil: true }, requests: 1, promptTokens: 10, completionTokens: 5, estimated: 'no' }],
}]), 'utf-8');

const { listJobs, createJob, cancelJob } = await import('../jobs.ts');

await check('L3: malformed job rows dropped/repaired, ids deduped, list capped at MAX_JOBS', async () => {
  const listed = await listJobs();
  assert.ok(listed.length <= 50, `loaded list must be capped at 50, got ${String(listed.length)}`);
  const ids = listed.map((j) => j.id);
  assert.ok(!ids.includes('job_no_prompt') && !ids.includes('job_no_session'), 'rows without prompt/sessionId must be dropped');
  assert.strictEqual(ids.filter((id) => id === 'job_done').length, 1, 'duplicate ids must be deduped');
  const mal = listed.find((j) => j.id === 'job_malformed_fields');
  assert.ok(mal, 'repairable row survives');
  assert.strictEqual(mal.startedAt, undefined);
  assert.strictEqual(mal.summary, undefined);
  assert.strictEqual(mal.filesChanged, undefined, 'non-array filesChanged must not reach the Dashboard');
  assert.strictEqual(mal.tokenUsage?.promptTokens, 0);
  assert.strictEqual(mal.tokenUsage?.byAgent?.coder, undefined, 'null byAgent entry must be dropped');
  assert.strictEqual(mal.tokenUsage?.byAgent?.main?.completionTokens, 5);
  const backups = fs.readdirSync(path.join(tmpRoot, 'data')).filter((f) => f.startsWith('jobs.json.corrupt-'));
  assert.ok(backups.length >= 1, 'dropped rows preserved to corrupt backup');
});

await check('L3: malformed usage row fields repaired to renderable types', async () => {
  const summary = await agentUsageSummary();
  const row = summary.turns[0];
  assert.ok(row);
  assert.strictEqual(typeof row.startedAt, 'number');
  assert.strictEqual(typeof row.endedAt, 'number');
  assert.strictEqual(typeof row.estimated, 'boolean');
  assert.strictEqual(typeof row.steps[0]?.kind, 'string');
  assert.strictEqual(row.steps[0]?.model, undefined);
  assert.strictEqual(row.steps[0]?.provider, undefined);
  assert.strictEqual(row.steps[0]?.keyName, undefined);
  assert.strictEqual(row.steps[0]?.note, undefined);
  assert.strictEqual(typeof row.steps[0]?.estimated, 'boolean');
});

// --- H1: terminal/cancelled job checkpoints are never re-driven ------------
await check('H1: boot resume skips checkpoints whose job is cancelled/finished and marks them interrupted', async () => {
  const { resumeInterruptedChatTurns } = await import('../apiOrchestrator.ts');
  const { loadTurnCheckpoint } = await import('../turnState.ts');
  const mk = (sessionId: string, turnId: string, jobId: string): Record<string, unknown> => ({
    turnId, sessionId, jobId, ownerKey: 'legacy', mode: 'coding',
    prompt: 'Build the thing', status: 'running', startedAt: now - 60_000, updatedAt: now - 30_000,
    actionSteps: [], activityLogs: [], actionLog: '', modifiedFiles: [], committedText: '',
    teamStatuses: [], pendingQuestion: null, failedApis: [], doneFiles: [], pendingFiles: [], failedFiles: [],
    checkpoint: {
      roundsCompleted: 1, mutatedFiles: [], didMutateFiles: false, calledAnyTool: false, planCompleted: false,
      skillsRead: [], repairRounds: 0, repairOutputTokens: 0, turnStartedAtMs: now - 60_000,
      verificationDone: false, continuationNudges: 0, reviewed: false,
    },
  });
  for (const [s, t, j] of [['sess-h1-cancel', 'turn_h1_cancel', 'job_cancelled'], ['sess-h1-done', 'turn_h1_done', 'job_done']] as const) {
    fs.writeFileSync(path.join(tmpRoot, 'data', 'turn-checkpoints', `${s}.json`), JSON.stringify(mk(s, t, j)), 'utf-8');
  }
  const resumed = await resumeInterruptedChatTurns();
  assert.strictEqual(resumed, 0, 'a cancelled/finished job turn must never be resurrected');
  for (const s of ['sess-h1-cancel', 'sess-h1-done']) {
    const after = await loadTurnCheckpoint(s);
    assert.strictEqual(after?.status, 'error', `${s} checkpoint must be marked interrupted, not left running`);
  }
});

// --- L6 + L7: per-pairing quota + prompt length ----------------------------
await check('L6: one pairing cannot fill the global queue (per-pairing live quota)', async () => {
  for (let i = 0; i < 10; i++) await createJob(`quota job ${String(i)}`, `sess-quota-${String(i)}`, 'pairing-quota');
  await assert.rejects(
    () => createJob('one too many', 'sess-quota-x', 'pairing-quota'),
    /too many|quota|limit/i,
    '11th live job for the same pairing must be refused inside createJob (tool path included)',
  );
  const other = await createJob('other pairing still works', 'sess-other', 'pairing-other');
  assert.ok(other.id, 'a different pairing must not be starved');
});

await check('L7: over-long prompt rejected loudly, long-but-legal prompt not truncated', async () => {
  await assert.rejects(() => createJob('x'.repeat(8001), 'sess-long', 'pairing-long'), /8000|too long/i);
  const job = await createJob('y'.repeat(3000), 'sess-long2', 'pairing-long');
  assert.strictEqual(job.prompt.length, 3000, 'a 3000-char spec must run whole, not cut at 2000');
});

// --- L2: save failure does not diverge in-memory state ----------------------
await check('L2: createJob rolls back when the save fails; cancel stays applied in memory', async () => {
  const jobsFile = path.join(tmpRoot, 'data', 'jobs.json');
  fs.rmSync(jobsFile, { force: true });
  fs.mkdirSync(jobsFile); // rename(tmp -> jobs.json) now fails
  try {
    await assert.rejects(() => createJob('doomed job', 'sess-doomed', 'pairing-doomed'));
    const listed = await listJobs();
    assert.ok(!listed.some((j) => j.prompt === 'doomed job'), 'a job the caller was told failed must not linger/run later');
    const queued = listed.find((j) => j.status === 'queued');
    assert.ok(queued);
    await assert.rejects(() => cancelJob(queued.id), 'persistence failure still surfaces');
    const after = (await listJobs()).find((j) => j.id === queued.id);
    assert.strictEqual(after?.status, 'failed', 'cancel remains applied in memory so the stop still works');
  } finally {
    fs.rmSync(jobsFile, { recursive: true, force: true });
  }
});

if (failures.length > 0) {
  console.error(`test-r2p2-s17-usage-jobs: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  console.error(`  (temp cwd left at ${tmpRoot} for inspection)`);
  process.exit(1);
}
console.log(`test-r2p2-s17-usage-jobs: all ${String(checks)} checks passed`);
