// Round-2 HIGHs, deploy cluster (2026-12-02): deploy reliability,
// job queue + job-scoped cancel, build_site import.
//
// Run: npx tsx server/agent/__tests__/test-r2-deploy.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services: global fetch is stubbed for the GitHub API (Octokit
// push) and the Render API; deploy-service records live in the temp
// cwd's data/ dir; jobs live in data/jobs.json. Every check is a
// NEGATIVE CONTROL — it FAILS on the old behaviour and passes only with
// the fix.
//
//   H3  push to a new branch forks from the repo's default branch
//       (createTree base_tree = default branch's tree; the new branch
//       ref is CREATED, not updated).
//   H6  a getRef that succeeds but whose commit cannot be read throws
//       (old code pushed with no base_tree and deleted the repo's files).
//   H4  ensureRepo refuses to create under a different owner than the
//       connected account.
//   H5  ensureRepo refuses an existing repo whose visibility mismatches.
//   H8  the per-service live URL outranks RENDER_SERVICE_URL.
//   H9  a second startDeploy for the same repo+branch returns the
//       running job instead of starting a parallel deploy.
//   H10 a stored service that 404s is dropped and re-created.
//   H11 a service created by an earlier deploy is re-attached by name
//       (no duplicate create).
//   S13-H2 jobs run FIFO (old code ran the newest job first).
//   S13-H3 job cancel is job-scoped (never touches the session flag).
//   S14-H1 build_site imports into the requesting session's dir; ZIP
//       entries that escape the dir are refused (zip-slip).
//   H63 the Deploy button stays disabled while a job is non-terminal.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SERVER_AUTH_TOKEN = 'test-server-token';
process.env.GITHUB_TOKEN = 'test-github-token';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = 'test-gemini-key';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.RENDER_API_KEY = 'test-render-key';
process.env.RENDER_DEPLOY_HOOK_URL = '';
process.env.RENDER_SERVICE_URL = '';
process.env.RENDER_SERVICE_ID = '';
process.env.RENDER_OWNER_ID = 'own-1';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2-deploy-'));
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_test'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_test', 'index.html'), '<!doctype html><title>test</title>\n', 'utf-8');
process.chdir(TMP_DIR);

const { ensureRepo, pushFilesToGitHub } = await import('../githubPush.ts');
import type { Octokit } from 'octokit';
const {
  getDeployJob,
  getDeployServiceRecord,
  storeDeployServiceRecord,
  deleteDeployServiceRecord,
  startDeploy,
} = await import('../deployService.ts');
// C1b: deploys push with the env token, which is owner-pairing-only —
// the ambient deploy legs run as a recorded owner pairing (isolated
// registry in the temp cwd; first registration claims ownership).
const OWNER_PAIRING = 'dd'.repeat(16);
const { registerPairing, setPairingRegistryFileForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');
setPairingRegistryFileForTests(path.join(TMP_DIR, 'data', 'pairings.json'));
setPairingRegistryMirrorForTests(null);
registerPairing(OWNER_PAIRING);

const { createJob, listJobs, startJobWorker } = await import('../jobs.ts');
const { cancelJobTurn, isJobTurnCancelled, isTurnCancelledFor, cancelTurn, isTurnCancelled } =
  await import('../apiOrchestrator.ts');
const { resolveBuildSiteDestDir, findUnsafeZipEntry } = await import('../nexusTools.ts');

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

function setEnv(name: string, value: string): void {
  process.env[name] = value;
}

// ---------------------------------------------------------------------------
// fetch stub: GitHub API (Octokit) + Render API, behaviour flags per case.
// ---------------------------------------------------------------------------
interface RecordedCall { method: string; url: string; body: unknown }
const renderCalls: RecordedCall[] = [];
const treeBodies: unknown[] = [];
let createRefBodies: unknown[] = [];
let updateRefCalls = 0;

const ghBehaviour = {
  /** repos.get: 'missing' (404) or 'exists' (200 with these fields). */
  repoGet: 'missing' as 'missing' | 'exists',
  repoPrivate: false,
  repoDefaultBranch: 'master',
  /** getRef heads/<branch>: sha or null (404). */
  refs: new Map<string, string>(),
  /** getCommit <sha>: tree sha or null (404). */
  commits: new Map<string, string>(),
};
const renderBehaviour = {
  /** GET /v1/services/<id>: 'missing' (404) or a url to return. */
  serviceById: new Map<string, string>(),
  /** GET /v1/services?limit=100: the list to return. */
  serviceList: [] as Array<{ id: string; name?: string; type?: string; url?: string; repo?: string; branch?: string }>,
  /** POST /v1/services: id of the created service. */
  createId: 'srv-new',
  /** POST /v1/services: url of the created service. */
  createUrl: 'https://my-shop.onrender.com',
  /** VER-M3: HTTP status the live probe (GET the service URL) answers. */
  probeStatus: 200,
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function parseBody(init: RequestInit | undefined): unknown {
  if (!init || typeof init.body !== 'string') return undefined;
  try { return JSON.parse(init.body) as unknown; } catch { return init.body; }
}

globalThis.fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  const body = parseBody(init);

  if (url.startsWith('https://api.render.com/v1/')) {
    renderCalls.push({ method, url, body });
    // R3-L3: getOwnerId verifies RENDER_OWNER_ID against /owners now —
    // the stub must answer it (user owner own-1, matching the env var).
    if (url === 'https://api.render.com/v1/owners' && method === 'GET') {
      return Promise.resolve(jsonResponse(200, [
        { owner: { id: 'own-1', type: 'user', name: 'test' }, cursor: 'c1' },
      ]));
    }
    if (url === 'https://api.render.com/v1/services?limit=100' && method === 'GET') {
      return Promise.resolve(jsonResponse(200, renderBehaviour.serviceList.map((s) => ({ service: s }))));
    }
    if (url === 'https://api.render.com/v1/services' && method === 'POST') {
      return Promise.resolve(jsonResponse(201, {
        service: { id: renderBehaviour.createId, serviceDetails: { url: renderBehaviour.createUrl } },
        deployId: 'dep-first',
      }));
    }
    // R2-P3-S10-L1: re-attach reads the latest deploy first; an
    // unreadable answer now refuses to trigger. The orphan's last
    // deploy is terminal, so this deploy triggers its own commit.
    if (/^https:\/\/api\.render\.com\/v1\/services\/[^/]+\/deploys\?limit=1$/.test(url) && method === 'GET') {
      return Promise.resolve(jsonResponse(200, [{ deploy: { id: 'dep-old', status: 'live' }, cursor: 'c' }]));
    }
    const triggerMatch = url.match(/^https:\/\/api\.render\.com\/v1\/services\/([^/]+)\/deploys$/);
    if (triggerMatch && method === 'POST') {
      return Promise.resolve(jsonResponse(201, { deploy: { id: 'dep-triggered' } }));
    }
    const pollMatch = url.match(/^https:\/\/api\.render\.com\/v1\/services\/([^/]+)\/deploys\/([^/]+)$/);
    if (pollMatch && method === 'GET') {
      return Promise.resolve(jsonResponse(200, { deploy: { status: 'live' } }));
    }
    const serviceMatch = url.match(/^https:\/\/api\.render\.com\/v1\/services\/([^/]+)$/);
    if (serviceMatch && method === 'GET') {
      const u = renderBehaviour.serviceById.get(serviceMatch[1]);
      if (u === undefined) return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
      return Promise.resolve(jsonResponse(200, { service: { id: serviceMatch[1], serviceDetails: { url: u } } }));
    }
    return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
  }

  if (url.startsWith('https://api.github.com/')) {
    if (url === 'https://api.github.com/user' && method === 'GET') {
      return Promise.resolve(jsonResponse(200, { login: 'test-user' }));
    }
    const repoGet = url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/);
    if (repoGet && method === 'GET') {
      if (ghBehaviour.repoGet === 'exists') {
        return Promise.resolve(jsonResponse(200, {
          html_url: `https://github.com/${repoGet[1]}/${repoGet[2]}`,
          private: ghBehaviour.repoPrivate,
          default_branch: ghBehaviour.repoDefaultBranch,
        }));
      }
      return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
    }
    if (url === 'https://api.github.com/user/repos' && method === 'POST') {
      const name = ((body as Record<string, unknown> | undefined)?.name as string) || 'repo';
      return Promise.resolve(jsonResponse(201, { html_url: `https://github.com/test-user/${name}` }));
    }
    const refGet = url.match(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/git\/ref\/heads(?:%2F|\/)([^/]+)$/);
    if (refGet && method === 'GET') {
      const sha = ghBehaviour.refs.get(refGet[1]);
      if (!sha) return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
      return Promise.resolve(jsonResponse(200, { object: { sha } }));
    }
    const commitGet = url.match(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/git\/commits\/([^/]+)$/);
    if (commitGet && method === 'GET') {
      const tree = ghBehaviour.commits.get(commitGet[1]);
      if (!tree) return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
      return Promise.resolve(jsonResponse(200, { tree: { sha: tree } }));
    }
    if (/\/git\/blobs$/.test(url) && method === 'POST') {
      return Promise.resolve(jsonResponse(201, { sha: 'blob-x' }));
    }
    if (/\/git\/trees$/.test(url) && method === 'POST') {
      treeBodies.push(body);
      return Promise.resolve(jsonResponse(201, { sha: 'tree-x' }));
    }
    if (/\/git\/commits$/.test(url) && method === 'POST') {
      return Promise.resolve(jsonResponse(201, {
        sha: 'commit-sha-abc123',
        html_url: 'https://github.com/test-user/my-shop/commit/commit-sha-abc123',
      }));
    }
    if (/\/git\/refs$/.test(url) && method === 'POST') {
      createRefBodies.push(body);
      return Promise.resolve(jsonResponse(201, {}));
    }
    const updateRef = url.match(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/git\/refs\/heads(?:%2F|\/)([^/]+)$/);
    if (updateRef && method === 'PATCH') {
      updateRefCalls += 1;
      return Promise.resolve(jsonResponse(200, {}));
    }
    return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
  }

  // VER-M3: the live probe — Render says "live", startDeploy fetches the
  // service URL once. Answered from renderBehaviour (default 200).
  if (/^https:\/\/[A-Za-z0-9-]+\.onrender\.com\/?$/.test(url)) {
    return Promise.resolve(jsonResponse(renderBehaviour.probeStatus, { ok: renderBehaviour.probeStatus === 200 }));
  }

  return Promise.resolve(jsonResponse(404, { message: 'unexpected URL in test stub' }));
};

function resetGh(): void {
  ghBehaviour.repoGet = 'missing';
  ghBehaviour.repoPrivate = false;
  ghBehaviour.repoDefaultBranch = 'master';
  ghBehaviour.refs.clear();
  ghBehaviour.commits.clear();
  treeBodies.length = 0;
  createRefBodies = [];
  updateRefCalls = 0;
}

async function waitForDeployTerminal(jobId: string): Promise<string> {
  const deadline = Date.now() + 60000;
  for (;;) {
    const job = getDeployJob(jobId);
    if (!job) throw new Error(`deploy job ${jobId} vanished`);
    if (['live', 'triggered', 'setup-needed', 'error'].includes(job.stage)) return job.stage;
    if (Date.now() > deadline) throw new Error(`deploy job ${jobId} still ${job.stage} after 60s`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

// ---------------------------------------------------------------------------
// H4 / H5 — ensureRepo (fake Octokit, no fetch stub needed).
// ---------------------------------------------------------------------------
function fakeOctokit(overrides: {
  repoGet?: () => Promise<{ data: Record<string, unknown> }>;
  create?: () => Promise<{ data: Record<string, unknown> }>;
  login?: string;
}): Octokit {
  let created = false;
  const api = {
    rest: {
      repos: {
        get: overrides.repoGet ?? (() => Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }))),
        createForAuthenticatedUser: overrides.create ?? (() => {
          created = true;
          return Promise.resolve({ data: { html_url: 'https://github.com/test-user/new-repo' } });
        }),
      },
      users: {
        getAuthenticated: () => Promise.resolve({ data: { login: overrides.login ?? 'test-user' } }),
      },
    },
  };
  (api as unknown as Record<string, unknown>).__created = () => created;
  return api as unknown as Octokit;
}

await check('H4: ensureRepo refuses to create under a different owner', async () => {
  const octokit = fakeOctokit({});
  await assert.rejects(
    ensureRepo(octokit, 'some-org', 'my-shop', false),
    /Cannot create repo some-org\/my-shop.*test-user/s,
  );
});

await check('H4 positive: create under the connected account works', async () => {
  const octokit = fakeOctokit({});
  const url = await ensureRepo(octokit, 'test-user', 'new-repo', false);
  assert.equal(url, 'https://github.com/test-user/new-repo');
});

await check('H5: ensureRepo refuses a visibility mismatch', async () => {
  const octokit = fakeOctokit({
    repoGet: () => Promise.resolve({ data: { html_url: 'https://github.com/test-user/my-shop', private: true } }),
  });
  await assert.rejects(
    ensureRepo(octokit, 'test-user', 'my-shop', false),
    /already exists as private but this deploy asked for public/,
  );
});

await check('H5 positive: matching visibility returns the repo', async () => {
  const octokit = fakeOctokit({
    repoGet: () => Promise.resolve({ data: { html_url: 'https://github.com/test-user/my-shop', private: false } }),
  });
  const url = await ensureRepo(octokit, 'test-user', 'my-shop', false);
  assert.equal(url, 'https://github.com/test-user/my-shop');
});

// ---------------------------------------------------------------------------
// H3 / H6 — pushFilesToGitHub base-commit handling (fetch stub).
// ---------------------------------------------------------------------------
await check('H3: new branch forks from the default branch (base_tree + createRef)', async () => {
  resetGh();
  ghBehaviour.repoGet = 'exists';
  ghBehaviour.refs.set('master', 'master-sha');
  ghBehaviour.commits.set('master-sha', 'master-tree');
  const result = await pushFilesToGitHub({
    token: 'test-github-token',
    repo: 'my-shop',
    branch: 'feature-x',
    message: 'test push',
    files: [{ repoPath: 'index.html', content: '<h1>hi</h1>' }],
  });
  assert.equal(result.commitSha, 'commit-sha-abc123');
  assert.equal(result.branch, 'feature-x');
  assert.equal(treeBodies.length, 1);
  const treeBody = treeBodies[0] as Record<string, unknown>;
  assert.equal(treeBody.base_tree, 'master-tree');
  assert.equal(createRefBodies.length, 1);
  assert.equal((createRefBodies[0] as Record<string, unknown>).ref, 'refs/heads/feature-x');
  assert.equal(updateRefCalls, 0);
});

await check('H6: unreadable head commit throws and never creates a tree', async () => {
  resetGh();
  ghBehaviour.repoGet = 'exists';
  ghBehaviour.refs.set('main', 'head-sha');
  // getCommit(head-sha) 404s — commits map has no entry for it.
  await assert.rejects(
    pushFilesToGitHub({
      token: 'test-github-token',
      repo: 'my-shop',
      branch: 'main',
      message: 'test push',
      files: [{ repoPath: 'index.html', content: '<h1>hi</h1>' }],
    }),
    /404|Not Found/,
  );
  assert.equal(treeBodies.length, 0);
});

// ---------------------------------------------------------------------------
// H9 — concurrent deploys for the same repo return the running job.
// ---------------------------------------------------------------------------
await check('H9: double startDeploy returns the same running job', async () => {
  setEnv('GITHUB_TOKEN', '');
  const first = await startDeploy({ sessionId: 'session_test', repo: 'my-shop', pairingId: OWNER_PAIRING });
  const second = await startDeploy({ sessionId: 'session_test', repo: 'my-shop', pairingId: OWNER_PAIRING });
  assert.equal(second.id, first.id);
  const stage = await waitForDeployTerminal(first.id);
  assert.equal(stage, 'setup-needed');
  // Guard released once terminal: a new deploy starts a new job.
  setEnv('GITHUB_TOKEN', 'test-github-token');
  resetGh();
  const third = await startDeploy({ sessionId: 'session_test', repo: 'my-shop', pairingId: OWNER_PAIRING });
  assert.notEqual(third.id, first.id);
  await waitForDeployTerminal(third.id);
  // Clean up the record the third deploy stored — later cases set their
  // own record preconditions.
  await deleteDeployServiceRecord('test-user/my-shop', 'main', null);
});

// ---------------------------------------------------------------------------
// H8 / H10 / H11 — full deploys through the Render API stub.
// ---------------------------------------------------------------------------
async function fullDeployCase(): Promise<void> {
  resetGh();
  renderCalls.length = 0;
  renderBehaviour.serviceById.clear();
  renderBehaviour.serviceList = [];
  renderBehaviour.createId = 'srv-new';
  renderBehaviour.createUrl = 'https://my-shop.onrender.com';
  setEnv('GITHUB_TOKEN', 'test-github-token');
  setEnv('RENDER_SERVICE_URL', 'https://wrong-env.onrender.com');
  // Each case sets its own record precondition — start clean
  // (both the legacy key and the owner pairing's key, C1b).
  await deleteDeployServiceRecord('test-user/my-shop', 'main', null);
  await deleteDeployServiceRecord('test-user/my-shop', 'main', OWNER_PAIRING);
}

await check('H8: live URL is the service URL, not RENDER_SERVICE_URL', async () => {
  await fullDeployCase();
  const job = await startDeploy({ sessionId: 'session_test', repo: 'my-shop', pairingId: OWNER_PAIRING });
  const stage = await waitForDeployTerminal(job.id);
  assert.equal(stage, 'live');
  const done = getDeployJob(job.id);
  assert.equal(done?.liveUrl, 'https://my-shop.onrender.com');
});

await check('H10: stored service that 404s is dropped and re-created', async () => {
  await fullDeployCase();
  const now = Date.now();
  await storeDeployServiceRecord({
    serviceId: 'srv-dead',
    repo: 'test-user/my-shop',
    branch: 'main',
    pairingId: OWNER_PAIRING,
    serviceUrl: 'https://dead.onrender.com',
    createdAtMs: now,
    updatedAtMs: now,
    schemaVersion: 1,
  });
  // GET /v1/services/srv-dead -> 404 (serviceById has no entry for it).
  renderBehaviour.serviceById.set('srv-new', 'https://my-shop.onrender.com');
  const job = await startDeploy({ sessionId: 'session_test', repo: 'my-shop', pairingId: OWNER_PAIRING });
  const stage = await waitForDeployTerminal(job.id);
  assert.equal(stage, 'live');
  const record = await getDeployServiceRecord('test-user/my-shop', 'main', OWNER_PAIRING);
  assert.equal(record?.serviceId, 'srv-new');
  assert.ok(renderCalls.some((c) => c.url === 'https://api.render.com/v1/services/srv-dead' && c.method === 'GET'));
  assert.ok(renderCalls.some((c) => c.url === 'https://api.render.com/v1/services' && c.method === 'POST'));
});

await check('H11: orphan service re-attached by name, no duplicate create', async () => {
  await fullDeployCase();
  // No stored record — but Render already has the service under its name.
  // L-R2-3: the list item carries its repo (as Render's real list items
  // do) — a no-repo item is verified via GET first and this stub's GET
  // carries no repo, so a repo-less orphan would no longer re-attach.
  renderBehaviour.serviceList = [
    { id: 'srv-orphan', name: 'my-shop', type: 'static_site', url: 'https://my-shop.onrender.com', repo: 'https://github.com/test-user/my-shop', branch: 'main' },
  ];
  renderBehaviour.serviceById.set('srv-orphan', 'https://my-shop.onrender.com');
  const createsBefore = renderCalls.filter((c) => c.url === 'https://api.render.com/v1/services' && c.method === 'POST').length;
  const job = await startDeploy({ sessionId: 'session_test', repo: 'my-shop', pairingId: OWNER_PAIRING });
  const stage = await waitForDeployTerminal(job.id);
  assert.equal(stage, 'live');
  const createsAfter = renderCalls.filter((c) => c.url === 'https://api.render.com/v1/services' && c.method === 'POST').length;
  assert.equal(createsAfter, createsBefore);
  const done = getDeployJob(job.id);
  assert.ok(done?.dashboardUrl?.includes('srv-orphan'), `dashboardUrl was ${done?.dashboardUrl ?? ''}`);
  assert.ok(renderCalls.some((c) => c.url === 'https://api.render.com/v1/services/srv-orphan/deploys' && c.method === 'POST'));
  const record = await getDeployServiceRecord('test-user/my-shop', 'main', OWNER_PAIRING);
  assert.equal(record?.serviceId, 'srv-orphan');
});

// ---------------------------------------------------------------------------
// S13-H2 — jobs run FIFO.
// ---------------------------------------------------------------------------
await check('S13-H2: queued jobs run in arrival order', async () => {
  const ran: string[] = [];
  startJobWorker((job) => {
    ran.push(job.id);
    return Promise.resolve({ summary: `did ${job.id}` });
  });
  const a = await createJob('job A', 'session_test', null);
  const b = await createJob('job B', 'session_test', null);
  const c = await createJob('job C', 'session_test', null);
  const deadline = Date.now() + 10000;
  for (;;) {
    const jobs = await listJobs(null);
    if (jobs.length >= 3 && jobs.every((j) => j.status === 'done')) break;
    if (Date.now() > deadline) throw new Error('jobs did not finish in 10s');
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.deepEqual(ran, [a.id, b.id, c.id]);
});

// ---------------------------------------------------------------------------
// S13-H3 — job cancel is job-scoped.
// ---------------------------------------------------------------------------
await check('S13-H3: cancelJobTurn stops only that job, never the session', () => {
  cancelJobTurn('job_1');
  assert.equal(isJobTurnCancelled('job_1'), true);
  assert.equal(isJobTurnCancelled('job_2'), false);
  assert.equal(isTurnCancelledFor({ sessionId: 's1', jobId: 'job_1' }), true);
  assert.equal(isTurnCancelledFor({ sessionId: 's1', jobId: 'job_2' }), false);
  assert.equal(isTurnCancelledFor({ sessionId: 's1' }), false);
  assert.equal(isTurnCancelled('s1'), false);
  cancelTurn('s1');
  assert.equal(isTurnCancelledFor({ sessionId: 's1' }), true);
  assert.equal(isTurnCancelledFor({ sessionId: 's2', jobId: 'job_2' }), false);
});

// ---------------------------------------------------------------------------
// S14-H1 — build_site import dir + zip-slip.
// ---------------------------------------------------------------------------
await check('S14-H1: build_site imports into the requesting session dir', () => {
  assert.equal(
    resolveBuildSiteDestDir('session_abc', 'nexus-site'),
    path.join(TMP_DIR, 'projects', 'session_abc'),
  );
  assert.equal(
    resolveBuildSiteDestDir(undefined, 'nexus-site'),
    path.join(TMP_DIR, 'projects', 'nexus-site'),
  );
  // R2-P3-S19-L5: an id the sanitiser rewrites gains a hash suffix so
  // colliding ids (sess/../evil vs sess:..:evil) get separate dirs —
  // still confined under projects/, never the shared sanitised name.
  const evilDir = resolveBuildSiteDestDir('sess/../evil', 'nexus-site');
  assert.match(path.basename(evilDir), /^sess____evil-[0-9a-f]{12}$/);
  assert.equal(path.dirname(evilDir), path.join(TMP_DIR, 'projects'));
  assert.notEqual(evilDir, resolveBuildSiteDestDir('sess:..:evil', 'nexus-site'));
});

await check('S14-H1/H52: ZIP entries escaping the dir are refused', () => {
  assert.equal(findUnsafeZipEntry(['index.html', 'assets/style.css']), undefined);
  assert.equal(findUnsafeZipEntry(['index.html', '../../.env']), '../../.env');
  assert.equal(findUnsafeZipEntry(['/etc/passwd']), '/etc/passwd');
  assert.equal(findUnsafeZipEntry(['..\\..\\secret.json']), '..\\..\\secret.json');
  assert.equal(findUnsafeZipEntry(['']), '');
});

// ---------------------------------------------------------------------------
// H63 — Deploy button stays disabled while a job is non-terminal.
// ---------------------------------------------------------------------------
await check('H63: Deploy button disabled while the job is still running', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = await fs.readFile(path.join(here, '../../../src/components/DeployButton.tsx'), 'utf-8');
  assert.ok(
    /disabled=\{[^}]*job !== null && !TERMINAL\.has\(job\.stage\)[^}]*\}/s.test(src),
    'disabled prop must include the non-terminal job condition',
  );
  assert.ok(!/disabled=\{loading \|\| \(status !== null && !status\.githubConnected\)\}/.test(src));
});

if (failures.length > 0) {
  console.error(`\ntest-r2-deploy: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
}
console.log(`test-r2-deploy: ${String(checks)}/${String(checks)} checks passed`);
