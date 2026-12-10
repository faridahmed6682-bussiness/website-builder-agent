// Audit round 2, pass 1, slice 17 — usage / jobs / lessons / plan files.
// R2-P1-S17-M1 (planFile case normalisation), L1 (lessons read-error
// overwrite), L3 (sanity-check delimiters), L4 (jobs row validation),
// L5 (tasks.md `..` escape in the completion check).
// L2 (lessons rename failure must rethrow) is verified by code review +
// tsc only: forcing rename-but-not-writeFile to fail needs fault
// injection, which has no black-box hook in this repo.
// Run: npx tsx server/agent/__tests__/test-r2-s17-usage-jobs.ts (exit 0 = pass)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-s17-test-'));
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

const { normalizePlanFile, sanityCheckPlan, persistPlanFiles, syncPlanTasksProgress, getRemainingPlanTasks } = await import('../planFile.ts');
const { readLessons } = await import('../lessons.ts');
const { listJobs } = await import('../jobs.ts');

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

// --- M1: normalizePlanFile lowercases the projects//src/ prefix ----------
await check('M1: Src/App.tsx normalises to src/App.tsx (planner model case)', () => {
  assert.strictEqual(normalizePlanFile('Src/App.tsx'), 'src/App.tsx');
  assert.strictEqual(normalizePlanFile('SRC/Components/Navbar.tsx'), 'src/Components/Navbar.tsx');
  assert.strictEqual(normalizePlanFile('Projects/sess1/package.json'), 'projects/sess1/package.json');
  assert.strictEqual(normalizePlanFile('PROJECTS/sess1/tsconfig.json'), 'projects/sess1/tsconfig.json');
  // Only the prefix is lowercased — the rest of the path keeps its case.
  assert.strictEqual(normalizePlanFile('Src/Components/Navbar.tsx'), 'src/Components/Navbar.tsx');
  // Lowercase input is unchanged.
  assert.strictEqual(normalizePlanFile('src/App.tsx'), 'src/App.tsx');
  assert.strictEqual(normalizePlanFile('projects/sess1/package.json'), 'projects/sess1/package.json');
  // A protected file stays refused even in model case.
  assert.strictEqual(normalizePlanFile('Projects/sess1/server.ts'), null);
  assert.strictEqual(normalizePlanFile('Projects/sess1/package-lock.json'), null);
});

await check('M1 end-to-end: a plan naming Src/*.tsx ticks off when the coder writes src/*.tsx', async () => {
  const sessionId = 's17-m1';
  const planText = [
    'ARCHITECTURE: React dashboard.',
    'FILE OPERATIONS: Write Src/App.tsx and Src/Sidebar.tsx.',
    'PARTS:',
    '1. Shell — files: Src/App.tsx, Src/Sidebar.tsx',
  ].join('\n');
  await persistPlanFiles(sessionId, 'Build dashboard', planText);
  const tasksMd = fs.readFileSync(path.join(tmpRoot, 'projects', sessionId, 'tasks.md'), 'utf-8');
  assert.match(tasksMd, /- \[ \] src\/App\.tsx/, `tasks.md must list the lowercased path, got:\n${tasksMd}`);
  assert.match(tasksMd, /- \[ \] src\/Sidebar\.tsx/);
  assert.doesNotMatch(tasksMd, /Src\//, 'no model-case prefix may survive into tasks.md');
  assert.deepStrictEqual(await getRemainingPlanTasks(sessionId), ['src/App.tsx', 'src/Sidebar.tsx']);

  // The coder writes src/App.tsx (lowercase) on disk.
  fs.mkdirSync(path.join(tmpRoot, 'projects', sessionId, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'projects', sessionId, 'src', 'App.tsx'), 'export default function App() { return null; }\n');
  const remaining = await syncPlanTasksProgress(sessionId, ['src/App.tsx']);
  assert.deepStrictEqual(remaining, ['src/Sidebar.tsx'], 'the done file must tick off, not be reported as remaining work');
  // Safety net: a mutated file spelled in model case still ticks off.
  const remaining2 = await syncPlanTasksProgress(sessionId, [`Projects/${sessionId}/Src/Sidebar.tsx`]);
  assert.deepStrictEqual(remaining2, [], 'model-case mutated path must tick off the lowercased entry');
});

// --- L5: a `..` entry in tasks.md must never tick itself done ------------
await check('L5: ../../package.json in tasks.md stays unchecked even though the escape target exists', async () => {
  const sessionId = 's17-l5';
  // The escape target exists (repo-root package.json equivalent).
  fs.writeFileSync(path.join(tmpRoot, 'package.json'), '{"name":"escape-target"}\n');
  const dir = path.join(tmpRoot, 'projects', sessionId);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tasks.md'), '# Tasks\n\n- [ ] ../../package.json\n- [ ] src/Real.tsx\n');
  fs.writeFileSync(path.join(dir, 'src', 'Real.tsx'), 'export default function Real() { return null; }\n');
  const remaining = await syncPlanTasksProgress(sessionId, []);
  assert.deepStrictEqual(remaining, ['../../package.json'], `the escape entry must stay remaining, got: ${JSON.stringify(remaining)}`);
  const tasksMd = fs.readFileSync(path.join(dir, 'tasks.md'), 'utf-8');
  assert.match(tasksMd, /- \[ \] \.\.\/\.\.\/package\.json/, 'the escape entry must stay unchecked in tasks.md');
  assert.match(tasksMd, /- \[x\] src\/Real\.tsx/, 'the real file must still tick off');
});

// --- L5 corner: a `..` mutated path normalises to '' too, and '' must
// never be a matchable done entry — otherwise a `..` mutated path would
// tick a `..` tasks.md entry done via the doneSet lookup.
await check('L5 corner: a `..` mutated path must not tick a `..` tasks.md entry done', async () => {
  const sessionId = 's17-l5b';
  const dir = path.join(tmpRoot, 'projects', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'tasks.md'), '# Tasks\n\n- [ ] ../../package.json\n');
  const remaining = await syncPlanTasksProgress(sessionId, ['../../package.json']);
  assert.deepStrictEqual(remaining, ['../../package.json'], `the escape entry must stay remaining even with a matching mutated path, got: ${JSON.stringify(remaining)}`);
  const tasksMd = fs.readFileSync(path.join(dir, 'tasks.md'), 'utf-8');
  assert.match(tasksMd, /- \[ \] \.\.\/\.\.\/package\.json/, 'the escape entry must stay unchecked in tasks.md');
});

// --- L3: sanityCheckPlan catches path tokens after ; | ) > * ---------------
await check('L3: sanityCheckPlan flags unsafe paths after ; | ) > * delimiters', () => {
  const planText = [
    'ARCHITECTURE: Shop.',
    'FILE OPERATIONS: files;src/../../x.ts and see)/etc/passwd and a|/etc/passwd and x*/etc/passwd and >/etc/passwd.',
  ].join('\n');
  const sanity = sanityCheckPlan(planText);
  assert.strictEqual(sanity.ok, false);
  for (const bad of ['src/../../x.ts', '/etc/passwd']) {
    assert.ok(sanity.issues.some((i) => i.includes(bad)), `expected a warning naming ${bad}, got: ${JSON.stringify(sanity.issues)}`);
  }
  // The previously-covered delimiters still work.
  const planText2 = [
    'ARCHITECTURE: Shop.',
    'FILE OPERATIONS: files: [src/../../y.ts] and start /etc/passwd here.',
  ].join('\n');
  const sanity2 = sanityCheckPlan(planText2);
  assert.ok(sanity2.issues.some((i) => i.includes('src/../../y.ts')), `expected a warning for src/../../y.ts, got: ${JSON.stringify(sanity2.issues)}`);
  assert.ok(sanity2.issues.some((i) => i.includes('/etc/passwd')), `expected a warning for /etc/passwd, got: ${JSON.stringify(sanity2.issues)}`);
  // A clean plan stays clean (no false positives from the wider class).
  const clean = sanityCheckPlan('ARCHITECTURE: Shop.\nFILE OPERATIONS: Write src/App.tsx and src/index.css.\n');
  assert.strictEqual(clean.ok, true, `clean plan must pass, got: ${JSON.stringify(clean.issues)}`);
});

// --- L4: jobs.json rows are validated at load ------------------------------
await check('L4: a null / malformed row in jobs.json no longer kills listJobs; dropped rows are preserved', async () => {
  fs.mkdirSync(path.join(tmpRoot, 'data'), { recursive: true });
  const good = { id: 'job_ok', prompt: 'build it', sessionId: 's1', status: 'done', createdAt: 123, finishedAt: 124 };
  const rows: unknown[] = [
    null,
    'not-an-object',
    42,
    { id: 'job_bad_status', status: 'weird', createdAt: 1 },
    { status: 'queued', createdAt: 1 },
    { id: '', status: 'queued', createdAt: 1 },
    { ...good, createdAt: 'not-a-number' },
  ];
  fs.writeFileSync(path.join(tmpRoot, 'data', 'jobs.json'), JSON.stringify(rows), 'utf-8');
  const listed = await listJobs();
  assert.strictEqual(listed.length, 1, `only the valid row must survive, got: ${JSON.stringify(listed)}`);
  assert.strictEqual(listed[0].id, 'job_ok');
  assert.strictEqual(listed[0].createdAt, 0, 'a non-numeric createdAt must be repaired to 0');
  const backups = fs.readdirSync(path.join(tmpRoot, 'data')).filter((f) => f.startsWith('jobs.json.corrupt-'));
  assert.strictEqual(backups.length, 1, `expected one corrupt backup, got: ${JSON.stringify(backups)}`);
  const dropped = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'data', backups[0]), 'utf-8')) as unknown[];
  assert.strictEqual(dropped.length, 6, `expected 6 dropped rows preserved, got ${String(dropped.length)}`);
  // A second call still works (the pump/list path must not crash on the loaded state).
  assert.strictEqual((await listJobs()).length, 1);
});

// --- L1: a non-ENOENT lessons read preserves the file ----------------------
// Run last: it renames data/lessons.md away to a backup.
await check('L1: an unreadable lessons file is preserved as *.unreadable-* and the seed is returned WITHOUT overwriting it', async () => {
  const dataDir = path.join(tmpRoot, 'data');
  // A directory in place of the file makes readFile fail with EISDIR
  // (a non-ENOENT read error, like EMFILE/EACCES in production).
  const lessonsDir = path.join(dataDir, 'lessons.md');
  fs.mkdirSync(lessonsDir, { recursive: true });
  fs.writeFileSync(path.join(lessonsDir, 'KEEP.txt'), 'real learned lessons\n');
  const text = await readLessons();
  assert.match(text, /Lessons — mistakes this agent has made/, 'the seed must be returned so the turn still gets lessons');
  assert.ok(!fs.existsSync(lessonsDir), 'the unreadable file must have been moved away, not left in place');
  const backups = fs.readdirSync(dataDir).filter((f) => f.startsWith('lessons.md.unreadable-'));
  assert.strictEqual(backups.length, 1, `expected one unreadable backup, got: ${JSON.stringify(backups)}`);
  const kept = fs.readFileSync(path.join(dataDir, backups[0], 'KEEP.txt'), 'utf-8');
  assert.strictEqual(kept, 'real learned lessons\n', 'the preserved backup must hold the original lessons');
  // And no fresh seed file was written over the live path by the read.
  assert.ok(!fs.existsSync(lessonsDir), 'no seed file may be written to the live path on a non-ENOENT read error');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`test-r2-s17-usage-jobs: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  console.error(`  (temp cwd left at ${tmpRoot} for inspection)`);
  process.exit(1);
}
console.log(`test-r2-s17-usage-jobs: all ${String(checks)} checks passed`);
