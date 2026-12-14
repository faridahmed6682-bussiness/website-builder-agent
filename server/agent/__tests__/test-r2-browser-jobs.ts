// Final audit Round 2 — cluster G2 (browser jobs): R2 M-2 / L-2.
//
// Run: npx tsx server/agent/__tests__/test-r2-browser-jobs.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for the worker's
// /api/job create / poll / resume endpoints; the two worker hosts are
// fake URLs so "primary down, secondary up" is a stub behaviour.
//
// Cases:
//   M-2 — browse_resume ownership: browse_job records the job on its
//     creating pairing (browseJobRegistry); the same pairing resumes
//     it; a foreign pairing is refused BEFORE any worker call; an id
//     this server never created is refused (fail closed); a legacy
//     (unstamped) job may be resumed by an owner pairing, not by a
//     second pairing; the record survives a restart (file persistence).
//     Static: browse_resume no longer consults the background-job
//     registry (getJob), which never contained browser-worker jobs.
//   L-2 — a job created on the secondary is resumed on the secondary:
//     the registry carries the creating worker's URL from creation to
//     resume, so the resume POST goes to the worker that holds the id.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Fake credentials — never real values.
const TEST_WORKER_KEY = 'fake-worker-key-for-tests-only';

process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_KEY;
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = TEST_WORKER_KEY;
process.env.SERVER_AUTH_TOKEN = 'test-server-token-r2-jobs';

const { executeNexusTool } = await import('../nexusTools.ts');
const {
  getBrowseJob,
  setBrowseJobsFileForTests,
  resetBrowseJobsForTests,
  dropBrowseJobsCacheForTests,
} = await import('../browseJobRegistry.ts');
const {
  registerPairing,
  setPairingRegistryFileForTests,
} = await import('../pairingRegistry.ts');

// pair-a is the owner pairing (first registered = owner); pair-b is a
// plain second pairing, never registered.
setPairingRegistryFileForTests(path.join(tmpdir(), `r2-jobs-pairings-${String(process.pid)}.json`));
registerPairing('pair-a');

// The registry persists to disk — point it at a temp file so these
// tests never touch the real data/browse-jobs.json.
setBrowseJobsFileForTests(path.join(tmpdir(), `r2-browse-jobs-${String(process.pid)}.json`));
resetBrowseJobsForTests();

// ---------------------------------------------------------------------------
// Fetch stub (worker /api/job create / poll / resume, two fake hosts)
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const J_PRIMARY = 'http://primary.example.test';
const J_SECONDARY = 'http://secondary.example.test';
let jobPrimary: 'refuse' | 'ok' = 'ok';
let jobSecondary: 'refuse' | 'ok' = 'ok';
const jobCalls: string[] = [];

function jobHostFetch(url: string, method: string): Promise<Response> {
  if (url.endsWith('/api/job') && method === 'POST') return Promise.resolve(jsonResponse({ jobId: 'job-9' }));
  const pollMatch = url.match(/\/api\/job\/([^/]+)$/);
  if (pollMatch && method === 'GET') return Promise.resolve(jsonResponse({ jobId: 'job-9', status: 'paused' }));
  const resumeMatch = url.match(/\/api\/job\/([^/]+)\/resume$/);
  if (resumeMatch && method === 'POST') return Promise.resolve(jsonResponse({ ok: true }));
  return Promise.resolve(jsonResponse({ ok: false, error: 'not found' }, 404));
}

globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  jobCalls.push(`${method} ${url}`);
  if (url.startsWith(J_PRIMARY)) {
    if (jobPrimary === 'refuse') return Promise.reject(new Error('connect ECONNREFUSED'));
    return jobHostFetch(url, method);
  }
  if (url.startsWith(J_SECONDARY)) {
    if (jobSecondary === 'refuse') return Promise.reject(new Error('connect ECONNREFUSED'));
    return jobHostFetch(url, method);
  }
  return Promise.resolve(jsonResponse({ ok: false, error: `unexpected fetch ${method} ${url}` }, 404));
};

async function withJobEnv<T>(primary: 'refuse' | 'ok', secondary: 'refuse' | 'ok', fn: () => Promise<T>): Promise<T> {
  const savedUrl = process.env.BROWSER_WORKER_URL || '';
  const savedUrl2 = process.env.BROWSER_WORKER_URL2 || '';
  jobPrimary = primary;
  jobSecondary = secondary;
  process.env.BROWSER_WORKER_URL = J_PRIMARY;
  process.env.BROWSER_WORKER_URL2 = J_SECONDARY;
  try {
    return await fn();
  } finally {
    process.env.BROWSER_WORKER_URL = savedUrl;
    if (savedUrl2) process.env.BROWSER_WORKER_URL2 = savedUrl2;
    else delete process.env.BROWSER_WORKER_URL2;
  }
}

function resumeCalls(): string[] {
  return jobCalls.filter((c) => c.includes('/resume'));
}

await check('M-2: browse_job records the job on its pairing; the same pairing resumes it on the recorded worker', async () => {
  resetBrowseJobsForTests();
  jobCalls.length = 0;
  const created = await withJobEnv('ok', 'ok', () => executeNexusTool('browse_job', { url: 'https://a.example/page', type: 'read' }, { pairingId: 'pair-a' }));
  assert.ok(!created.error, `browse_job must succeed, got: ${String(created.error)}`);
  assert.ok(typeof created.message === 'string' && created.message.includes('job-9'), `the paused message must name the job id, got: ${String(created.message)}`);
  const record = await getBrowseJob('job-9');
  assert.ok(record, 'browse_job must record the job in the browse-job registry');
  assert.strictEqual(record.pairingId, 'pair-a', 'the record must stamp the creating pairing');
  assert.strictEqual(record.workerUrl, J_PRIMARY, 'the record must carry the worker the job runs on');
  const before = resumeCalls().length;
  const resumed = await withJobEnv('ok', 'ok', () => executeNexusTool('browse_resume', { jobId: 'job-9' }, { pairingId: 'pair-a' }));
  assert.ok(!resumed.error, `the owning pairing must resume its own job, got: ${String(resumed.error)}`);
  assert.ok(typeof resumed.message === 'string' && resumed.message.includes('Resume requested for job job-9'), `the resume must confirm, got: ${String(resumed.message)}`);
  assert.strictEqual(resumeCalls().length, before + 1, 'exactly one resume call must be made');
  assert.strictEqual(resumeCalls()[resumeCalls().length - 1], `POST ${J_PRIMARY}/api/job/job-9/resume`, 'the resume must go to the recorded worker');
});

await check('M-2: a foreign pairing cannot resume another pairing\'s job (refused before any worker call)', async () => {
  const before = resumeCalls().length;
  const resumed = await withJobEnv('ok', 'ok', () => executeNexusTool('browse_resume', { jobId: 'job-9' }, { pairingId: 'pair-b' }));
  assert.ok(typeof resumed.error === 'string' && resumed.error.includes('belongs to another browser'), `a foreign resume must be refused, got: ${String(resumed.error || resumed.message)}`);
  assert.strictEqual(resumeCalls().length, before, 'a refused resume must never reach the worker');
});

await check('M-2: an unknown job id is refused (fail closed)', async () => {
  const before = resumeCalls().length;
  const resumed = await withJobEnv('ok', 'ok', () => executeNexusTool('browse_resume', { jobId: 'job-never-created' }, { pairingId: 'pair-a' }));
  assert.ok(typeof resumed.error === 'string' && resumed.error.includes('Unknown browse job job-never-created'), `an unknown id must be refused, got: ${String(resumed.error || resumed.message)}`);
  assert.strictEqual(resumeCalls().length, before, 'an unknown-id resume must never reach the worker');
});

await check('M-2: a legacy job may be resumed by an owner pairing, not by a second pairing', async () => {
  resetBrowseJobsForTests();
  jobCalls.length = 0;
  const created = await withJobEnv('ok', 'ok', () => executeNexusTool('browse_job', { url: 'https://a.example/page', type: 'read' }, { pairingId: null }));
  assert.ok(!created.error, `a legacy browse_job must succeed, got: ${String(created.error)}`);
  const record = await getBrowseJob('job-9');
  assert.strictEqual(record?.pairingId, null, 'a pairing-less creation must record a null (legacy) owner');
  const ownerResumed = await withJobEnv('ok', 'ok', () => executeNexusTool('browse_resume', { jobId: 'job-9' }, { pairingId: 'pair-a' }));
  assert.ok(!ownerResumed.error, `an owner pairing must resume a legacy job, got: ${String(ownerResumed.error)}`);
  const before = resumeCalls().length;
  const secondResumed = await withJobEnv('ok', 'ok', () => executeNexusTool('browse_resume', { jobId: 'job-9' }, { pairingId: 'pair-b' }));
  assert.ok(typeof secondResumed.error === 'string' && secondResumed.error.includes('belongs to another browser'), `a second pairing must not resume a legacy job, got: ${String(secondResumed.error || secondResumed.message)}`);
  assert.strictEqual(resumeCalls().length, before, 'the refused legacy resume must never reach the worker');
});

await check('L-2: a job created on the secondary is resumed on the secondary', async () => {
  resetBrowseJobsForTests();
  jobCalls.length = 0;
  const created = await withJobEnv('refuse', 'ok', () => executeNexusTool('browse_job', { url: 'https://a.example/page', type: 'read' }, { pairingId: 'pair-a' }));
  assert.ok(!created.error, `browse_job must succeed via failover, got: ${String(created.error)}`);
  const record = await getBrowseJob('job-9');
  assert.strictEqual(record?.workerUrl, J_SECONDARY, `the record must carry the secondary (the creating worker), got: ${String(record?.workerUrl)}`);
  const resumed = await withJobEnv('refuse', 'ok', () => executeNexusTool('browse_resume', { jobId: 'job-9' }, { pairingId: 'pair-a' }));
  assert.ok(!resumed.error, `the resume must succeed on the secondary, got: ${String(resumed.error)}`);
  const resumes = resumeCalls();
  assert.strictEqual(resumes.length, 1, `exactly one resume call must be made, got: ${resumes.join(', ')}`);
  assert.strictEqual(resumes[0], `POST ${J_SECONDARY}/api/job/job-9/resume`, 'the resume must go to the secondary, where the job id exists');
  assert.ok(!jobCalls.some((c) => c.includes(`${J_PRIMARY}/api/job/job-9/resume`)), 'the resume must never go to the primary, where the id does not exist');
});

await check('M-2: the registry survives a restart (file persistence)', async () => {
  // The L-2 check above left a pair-a / secondary record for job-9.
  // Drop the in-memory cache (a simulated restart) — the record must
  // come back from the file, so a resume after a redeploy still works
  // and fail-closed does not lock the owner out of their own job.
  dropBrowseJobsCacheForTests();
  const record = await getBrowseJob('job-9');
  assert.ok(record, 'the record must be reloaded from the persisted file after a restart');
  assert.strictEqual(record.pairingId, 'pair-a');
  assert.strictEqual(record.workerUrl, J_SECONDARY);
  resetBrowseJobsForTests();
});

await check('M-2 static: browse_resume no longer consults the background-job registry', () => {
  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(HERE, '..', '..', '..');
  const toolsSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'nexusTools.ts'), 'utf8');
  assert.ok(!toolsSrc.includes('getJob(jobId)'), 'execBrowseResume must not look the job up in the background-job registry (it never contains browser-worker jobs)');
  assert.ok(toolsSrc.includes('getBrowseJob(jobId)'), 'execBrowseResume must check the pairing-stamped browse-job registry');
  assert.ok(toolsSrc.includes('recordBrowseJob(jobId,'), 'execBrowseJob must record the job at creation');
  assert.ok(toolsSrc.includes('resumeBrowseJob(jobId, cookies, resumeWorkerUrl)'), 'execBrowseResume must pass the recorded worker URL to the resume');
  assert.ok(!toolsSrc.includes("from './jobs.ts'"), 'nexusTools must no longer import the background-job registry for browse jobs');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
