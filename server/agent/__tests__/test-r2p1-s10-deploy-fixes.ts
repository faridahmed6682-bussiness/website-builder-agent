// Round-2 Pass-1 slice 10 fixes (2026-12-10) — deploy cluster.
//
// Run: npx tsx server/agent/__tests__/test-r2p1-s10-deploy-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// No live GitHub or Render needed: global fetch is stubbed for both the
// GitHub API (Octokit push) and the Render API, Firestore is an
// in-memory fake injected via setDeployServicesCloudHandleForTests, and
// the JSON-fallback cases run in a temp cwd with a real projects/ dir.
//
//   L1  the 50-job cap must never evict an in-flight deploy (the old
//       hard cap deleted the oldest entry whatever its stage, dropping
//       its guard so a re-click double-deployed).
//   L2  deploy jobs are persisted (Firestore, else data/deploy-jobs.json)
//       and restored at boot — a restart mid-poll no longer 404s the
//       job or loses its guard.
//   L3  the deploy-services file fallback is a serialised
//       read-modify-write: concurrent stores/deletes cannot lose each
//       other's record.
//   L4  a 409 from createStaticSite re-lists once and re-attaches when
//       the service is there now (cross-pairing create race) instead of
//       telling the user to rename the repo.
//   L5  `triggered` holds its guard for TRIGGERED_DEPLOY_GUARD_TTL_MS:
//       a retry while the Render deploy is still running returns the
//       running job; only an expired hold lets a new deploy start.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const TEST_API_KEY = 'rnd_test-fake-render-api-key';
const TEST_GITHUB_TOKEN = 'ghp_test-fake-github-token';
const PUSHED_COMMIT_SHA = 'commit-sha-abc123';
const HOOK_URL = 'https://api.render.com/deploy/srv-hook?key=test';
const TERMINAL = new Set(['live', 'triggered', 'setup-needed', 'error']);

// Env is read at call time by deployService/renderApi, but set it before
// the import anyway (same pattern as test-deploy-status.ts).
process.env.GITHUB_TOKEN = TEST_GITHUB_TOKEN;
process.env.SERVER_AUTH_TOKEN = '';
process.env.RENDER_API_KEY = TEST_API_KEY;
process.env.RENDER_DEPLOY_HOOK_URL = '';
process.env.RENDER_SERVICE_URL = '';
process.env.RENDER_SERVICE_ID = '';
process.env.RENDER_OWNER_ID = '';

// Temp cwd with a real session project — startDeploy resolves the
// project from process.cwd()/projects/<sessionId> (S18-H6), and the
// deploy-services.json / deploy-jobs.json fallbacks live under
// process.cwd()/data. chdir BEFORE importing deployService: its data
// paths are resolved at module load (same as githubAuth.ts).
const ORIGINAL_CWD = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2p1-s10-'));
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_test'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_test', 'index.html'), '<!doctype html><title>test</title>\n', 'utf-8');
process.chdir(TMP_DIR);

const {
  clearDeployJobsForTests,
  deleteDeployServiceRecord,
  deployInFlightGuardForTests,
  deployJobsCountForTests,
  getDeployJob,
  persistDeployJob,
  restoreDeployJobs,
  setDeployServicesCloudHandleForTests,
  startDeploy,
  storeDeployServiceRecord,
  TRIGGERED_DEPLOY_GUARD_TTL_MS,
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

const { createStaticSite } = await import('../renderApi.ts');
import type { Firestore } from 'firebase-admin/firestore';

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function setEnv(name: string, value: string | undefined): void {
  // Empty string is falsy everywhere these vars are read (Boolean(...) /
  // `if (envToken)`), so it is equivalent to unset for the checks below
  // and avoids the dynamic-delete lint rule.
  process.env[name] = value === undefined ? '' : value;
}

// ---------------------------------------------------------------------------
// In-memory fake Firestore (doc get/set + collection get for the
// deployJobs scan restoreDeployJobs uses). Same shape as
// test-render-auto-deploy.ts.
// ---------------------------------------------------------------------------
class FakeRef {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly path: string,
  ) {}

  collection(name: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${name}`);
  }

  doc(id: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${id}`);
  }

  get(): Promise<{
    exists: boolean;
    data: () => unknown;
    docs: Array<{ data: () => unknown }>;
  }> {
    const data = this.store.get(this.path);
    const prefix = `${this.path}/`;
    const docs: Array<{ data: () => unknown }> = [];
    for (const [k, v] of this.store) {
      if (k.startsWith(prefix) && !k.slice(prefix.length).includes('/')) {
        docs.push({ data: () => v });
      }
    }
    return Promise.resolve({ exists: data !== undefined, data: () => data, docs });
  }

  set(data: Record<string, unknown>): Promise<void> {
    this.store.set(this.path, { ...data });
    return Promise.resolve();
  }

  delete(): Promise<void> {
    this.store.delete(this.path);
    return Promise.resolve();
  }
}

class FakeFirestore {
  readonly store = new Map<string, unknown>();

  collection(name: string): FakeRef {
    return new FakeRef(this.store, name);
  }
}

const fakeDb = new FakeFirestore();
setDeployServicesCloudHandleForTests({
  db: fakeDb as unknown as Firestore,
  uid: 'test-uid',
});

// ---------------------------------------------------------------------------
// fetch stub: GitHub API (Octokit push) + Render API. Behaviour flags
// per case. Every call is recorded so the tests can assert exactly
// which calls happened (L5: a guarded retry must not push again).
// ---------------------------------------------------------------------------
interface RecordedCall {
  method: string;
  url: string;
  body: unknown;
}
const renderCalls: RecordedCall[] = [];
const githubCalls: RecordedCall[] = [];
/** L1/L2: when true, GET /user never resolves, so the push hangs and
 * the deploy stays in-flight (no timers are created, so the process
 * still exits at the end of the file). */
let hangPush = false;
/** L2/L5: the service list to return for GET /services?limit=100. */
let serviceList: Array<Record<string, unknown>> = [];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function parseBody(init: RequestInit | undefined): unknown {
  if (!init || typeof init.body !== 'string') return undefined;
  try {
    return JSON.parse(init.body) as unknown;
  } catch {
    return init.body;
  }
}

const realFetch = globalThis.fetch;
globalThis.fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  const body = parseBody(init);

  // ---- Render API ----
  if (url.startsWith('https://api.render.com/v1/')) {
    renderCalls.push({ method, url, body });
    if (url === 'https://api.render.com/v1/owners' && method === 'GET') {
      return Promise.resolve(jsonResponse(200, [
        { owner: { id: 'own-1', type: 'user', name: 'test' }, cursor: 'c1' },
      ]));
    }
    if (url === 'https://api.render.com/v1/services' && method === 'POST') {
      const repoBody = (body as Record<string, unknown> | undefined) || {};
      const repoUrl = typeof repoBody.repo === 'string' ? repoBody.repo : '';
      const slug = repoUrl.split('/').pop() || 'site';
      return Promise.resolve(
        jsonResponse(201, {
          service: { id: `srv-${slug}`, serviceDetails: { url: `https://${slug}.onrender.com` } },
          deployId: 'dep-first',
        }),
      );
    }
    const triggerMatch = url.match(/^https:\/\/api\.render\.com\/v1\/services\/([^/]+)\/deploys$/);
    if (triggerMatch && method === 'POST') {
      return Promise.resolve(jsonResponse(201, { deploy: { id: 'dep-triggered' } }));
    }
    const pollMatch = url.match(/^https:\/\/api\.render\.com\/v1\/services\/([^/]+)\/deploys\/([^/]+)$/);
    if (pollMatch && method === 'GET') {
      return Promise.resolve(jsonResponse(200, { deploy: { status: 'live' } }));
    }
    if (url === 'https://api.render.com/v1/services?limit=100' && method === 'GET') {
      return Promise.resolve(jsonResponse(200, serviceList));
    }
    const serviceMatch = url.match(/^https:\/\/api\.render\.com\/v1\/services\/([^/]+)$/);
    if (serviceMatch && method === 'GET') {
      return Promise.resolve(
        jsonResponse(200, { service: { id: serviceMatch[1], serviceDetails: { url: 'https://fallback.onrender.com' } } }),
      );
    }
    return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
  }

  // ---- Legacy deploy hook (L5) ----
  if (url === HOOK_URL && method === 'POST') {
    return Promise.resolve(jsonResponse(200, {}));
  }

  // ---- GitHub API (Octokit) ----
  if (url.startsWith('https://api.github.com/')) {
    githubCalls.push({ method, url, body });
    if (url === 'https://api.github.com/user' && method === 'GET') {
      if (hangPush) return new Promise<Response>(() => {});
      return Promise.resolve(jsonResponse(200, { login: 'test-user', avatar_url: 'https://example.invalid/a.png' }));
    }
    const repoGet = url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/);
    if (repoGet && method === 'GET') {
      return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
    }
    if (url === 'https://api.github.com/user/repos' && method === 'POST') {
      const name = ((body as Record<string, unknown> | undefined)?.name as string) || 'repo';
      return Promise.resolve(jsonResponse(201, { html_url: `https://github.com/test-user/${name}` }));
    }
    const refGet = url.match(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/git\/ref\/heads\/main$/);
    if (refGet && method === 'GET') {
      return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
    }
    if (/\/git\/blobs$/.test(url) && method === 'POST') {
      return Promise.resolve(jsonResponse(201, { sha: 'blob-x' }));
    }
    if (/\/git\/trees$/.test(url) && method === 'POST') {
      return Promise.resolve(jsonResponse(201, { sha: 'tree-x' }));
    }
    if (/\/git\/commits$/.test(url) && method === 'POST') {
      return Promise.resolve(
        jsonResponse(201, {
          sha: PUSHED_COMMIT_SHA,
          html_url: `https://github.com/test-user/my-shop/commit/${PUSHED_COMMIT_SHA}`,
        }),
      );
    }
    if (/\/git\/refs$/.test(url) && method === 'POST') {
      return Promise.resolve(jsonResponse(201, {}));
    }
    return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
  }

  // VER-M3: the live probe — Render says "live", startDeploy fetches the
  // service URL once.
  if (/^https:\/\/[A-Za-z0-9-]+\.onrender\.com\/?$/.test(url)) {
    return Promise.resolve(jsonResponse(200, { ok: true }));
  }

  return Promise.resolve(jsonResponse(404, { message: 'unexpected URL in test stub' }));
};

async function waitForTerminal(jobId: string): Promise<{
  id: string;
  stage: string;
  message: string;
  liveUrl?: string;
  error?: string;
  setupNeeded?: string[];
}> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const job = getDeployJob(jobId);
    if (job && TERMINAL.has(job.stage)) return job;
    if (Date.now() > deadline) {
      throw new Error(`job ${jobId} did not reach a terminal stage (last: ${job?.stage ?? 'missing'})`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

const savedEnv: Record<string, string | undefined> = {
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  RENDER_API_KEY: process.env.RENDER_API_KEY,
  RENDER_DEPLOY_HOOK_URL: process.env.RENDER_DEPLOY_HOOK_URL,
  RENDER_SERVICE_URL: process.env.RENDER_SERVICE_URL,
  RENDER_SERVICE_ID: process.env.RENDER_SERVICE_ID,
  RENDER_OWNER_ID: process.env.RENDER_OWNER_ID,
};

try {
  // --- L4: 409 from createStaticSite re-lists and re-attaches. ------
  await check('L4: 409 re-attaches when the re-list finds the service (cross-pairing create race)', async () => {
    const fetch409ThenList = (list: unknown): typeof fetch => {
      return (async (input: unknown, init?: RequestInit): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);
        const method = (init?.method || 'GET').toUpperCase();
        if (url === 'https://api.render.com/v1/owners' && method === 'GET') {
          return jsonResponse(200, [{ owner: { id: 'own-1', type: 'user', name: 'test' }, cursor: 'c1' }]);
        }
        if (url === 'https://api.render.com/v1/services' && method === 'POST') {
          return jsonResponse(409, { message: 'Name already taken' });
        }
        if (url === 'https://api.render.com/v1/services?limit=100' && method === 'GET') {
          return jsonResponse(200, list);
        }
        return jsonResponse(404, { message: 'not found (test stub)' });
      }) as typeof fetch;
    };
    const winner = [
      { service: { id: 'srv-winner', name: 'test-user-my-shop', type: 'static_site', repo: 'https://github.com/test-user/my-shop', branch: 'main', serviceDetails: { url: 'https://my-shop.onrender.com' } } },
    ];
    const reattached = await createStaticSite(
      'k',
      { name: 'test-user-my-shop', repoUrl: 'https://github.com/test-user/my-shop', branch: 'main' },
      fetch409ThenList(winner),
    );
    assert.strictEqual(reattached.service.id, 'srv-winner', 'must re-attach to the service the other pairing just created');
    assert.strictEqual(reattached.service.url, 'https://my-shop.onrender.com');
    assert.strictEqual(reattached.deployId, undefined, 'no deploy id is known for the re-attached service — the caller triggers it');
  });

  await check('L4: 409 still says rename-the-repo when the re-list finds nothing', async () => {
    const fetch409EmptyList = (async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (url === 'https://api.render.com/v1/owners' && method === 'GET') {
        return jsonResponse(200, [{ owner: { id: 'own-1', type: 'user', name: 'test' }, cursor: 'c1' }]);
      }
      if (url === 'https://api.render.com/v1/services' && method === 'POST') {
        return jsonResponse(409, { message: 'Name already taken' });
      }
      if (url === 'https://api.render.com/v1/services?limit=100' && method === 'GET') {
        return jsonResponse(200, []);
      }
      return jsonResponse(404, { message: 'not found (test stub)' });
    }) as typeof fetch;
    await assert.rejects(
      () => createStaticSite(
        'k',
        { name: 'test-user-my-shop', repoUrl: 'https://github.com/test-user/my-shop', branch: 'main' },
        fetch409EmptyList,
      ),
      /rename the repo/,
    );
  });

  await check('L4: 409 with a failing re-list fails as a list failure (try again), not a rename', async () => {
    const fetch409ListFails = (async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (url === 'https://api.render.com/v1/owners' && method === 'GET') {
        return jsonResponse(200, [{ owner: { id: 'own-1', type: 'user', name: 'test' }, cursor: 'c1' }]);
      }
      if (url === 'https://api.render.com/v1/services' && method === 'POST') {
        return jsonResponse(409, { message: 'Name already taken' });
      }
      if (url === 'https://api.render.com/v1/services?limit=100' && method === 'GET') {
        return jsonResponse(500, { message: 'Server Error' });
      }
      return jsonResponse(404, { message: 'not found (test stub)' });
    }) as typeof fetch;
    await assert.rejects(
      () => createStaticSite(
        'k',
        { name: 'test-user-my-shop', repoUrl: 'https://github.com/test-user/my-shop', branch: 'main' },
        fetch409ListFails,
      ),
      /Could not list Render services/,
    );
  });

  // --- L5: `triggered` holds the guard. -------------------------------
  await check('L5: a retry while the deploy is `triggered` returns the running job (no second push)', async () => {
    setEnv('RENDER_API_KEY', undefined);
    setEnv('RENDER_DEPLOY_HOOK_URL', HOOK_URL);
    setEnv('RENDER_SERVICE_URL', undefined);
    githubCalls.length = 0;
    const first = await startDeploy({ sessionId: 'session_test', repo: 'test-user/hook-shop', pairingId: OWNER_PAIRING });
    const done = await waitForTerminal(first.id);
    assert.strictEqual(done.stage, 'triggered', `expected triggered, got ${done.stage}: ${done.error || done.message}`);
    const pushesBefore = githubCalls.length;
    assert.ok(pushesBefore > 0, 'the first deploy must have pushed');
    const retry = await startDeploy({ sessionId: 'session_test', repo: 'test-user/hook-shop', pairingId: OWNER_PAIRING });
    assert.strictEqual(retry.id, first.id, 'the retry must return the running job, not start a second deploy');
    assert.strictEqual(githubCalls.length, pushesBefore, 'the retry must not push again');
    setEnv('RENDER_API_KEY', TEST_API_KEY);
    setEnv('RENDER_DEPLOY_HOOK_URL', undefined);
  });

  await check('L5: once the `triggered` guard hold expires, a retry starts a new deploy', async () => {
    setEnv('RENDER_API_KEY', undefined);
    setEnv('RENDER_DEPLOY_HOOK_URL', HOOK_URL);
    const first = await startDeploy({ sessionId: 'session_test', repo: 'test-user/hook-shop-2', pairingId: OWNER_PAIRING });
    const done = await waitForTerminal(first.id);
    assert.strictEqual(done.stage, 'triggered');
    // Age the job past the hold. R2-P2-S10-L3: the legacy-hook hold
    // is now an explicit guardHoldUntil (~2 min), so age that too.
    const stored = getDeployJob(first.id);
    assert.ok(stored, 'job must still be tracked');
    stored.updatedAt = new Date(Date.now() - TRIGGERED_DEPLOY_GUARD_TTL_MS - 60_000).toISOString();
    stored.guardHoldUntil = new Date(Date.now() - 60_000).toISOString();
    const retry = await startDeploy({ sessionId: 'session_test', repo: 'test-user/hook-shop-2', pairingId: OWNER_PAIRING });
    assert.notEqual(retry.id, first.id, 'an expired `triggered` hold must let a new deploy start');
    const redone = await waitForTerminal(retry.id);
    assert.strictEqual(redone.stage, 'triggered');
    setEnv('RENDER_API_KEY', TEST_API_KEY);
    setEnv('RENDER_DEPLOY_HOOK_URL', undefined);
  });

  // --- L2: jobs persist and restore. -----------------------------------
  await check('L2: a finished deploy is persisted and survives a simulated restart', async () => {
    setEnv('RENDER_API_KEY', TEST_API_KEY);
    setEnv('RENDER_DEPLOY_HOOK_URL', undefined);
    serviceList = [];
    const job = await startDeploy({ sessionId: 'session_test', repo: 'test-user/l2-live-shop', pairingId: OWNER_PAIRING });
    const done = await waitForTerminal(job.id);
    assert.strictEqual(done.stage, 'live', `expected live, got ${done.stage}: ${done.error || done.message}`);
    // Flush the final stage deterministically (update() persists
    // fire-and-forget, so the last write may still be in flight).
    await persistDeployJob(getDeployJob(job.id)!);
    const stored = fakeDb.store.get(`nexus_users/test-uid/deployJobs/${job.id}`) as Record<string, unknown> | undefined;
    assert.ok(stored, 'the job must be persisted to Firestore');
    assert.strictEqual(stored.stage, 'live');
    // Simulate the restart: drop the in-memory map + guards.
    clearDeployJobsForTests();
    assert.strictEqual(getDeployJob(job.id), undefined, 'the job must be gone from memory after the simulated restart');
    await restoreDeployJobs();
    const restored = getDeployJob(job.id);
    assert.ok(restored, 'the job must come back from durable storage');
    assert.strictEqual(restored.stage, 'live');
    assert.strictEqual(restored.liveUrl, done.liveUrl);
    clearDeployJobsForTests();
  });

  await check('L2/L8: a pre-trigger in-flight deploy restores as retryable error, not `triggered`', async () => {
    setEnv('RENDER_API_KEY', TEST_API_KEY);
    hangPush = true;
    const job = await startDeploy({ sessionId: 'session_test', repo: 'test-user/l2-hang-shop', pairingId: OWNER_PAIRING });
    // Let the body reach the push (and persist the `pushing` stage).
    // Poll instead of a fixed sleep — under load 150 ms is not enough
    // for the body to reach the push (R2-P2-S10 flake).
    for (let i = 0; i < 100 && getDeployJob(job.id)?.stage !== 'pushing'; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const inFlight = getDeployJob(job.id);
    assert.ok(inFlight, 'the in-flight job must be tracked');
    assert.strictEqual(inFlight.stage, 'pushing');
    await persistDeployJob(inFlight);
    clearDeployJobsForTests();
    assert.strictEqual(getDeployJob(job.id), undefined, 'the job must be gone from memory after the simulated restart');
    await restoreDeployJobs();
    const restored = getDeployJob(job.id);
    assert.ok(restored, 'the in-flight job must come back from durable storage');
    // R2-P3-S10-L8: this job died while PUSHING — nothing was ever
    // triggered on Render, so it must not claim to be running there
    // or hold a 30-minute retry block. (A render-triggered job
    // still restores as `triggered`; pinned in the r2p3 suite.)
    assert.strictEqual(restored.stage, 'error', 'a pre-trigger job comes back retryable, not as `triggered`');
    assert.match(restored.message, /server restarted/i, 'the restored job must say the server restarted');
    assert.match(restored.message, /deploy again/i);
    // A retry for the same repo starts a NEW job (no guard hold).
    const retry = await startDeploy({ sessionId: 'session_test', repo: 'test-user/l2-hang-shop', pairingId: OWNER_PAIRING });
    assert.notStrictEqual(retry.id, job.id, 'a retry after the restart must start fresh');
    clearDeployJobsForTests();
    // hangPush stays true (same reason as the L1 check): this body
    // stays hung on the stubbed fetch and can never write again.
  });

  // --- L3: concurrent file-fallback stores/deletes do not lose records.
  await check('L3: concurrent file-fallback stores both survive (serialised read-modify-write)', async () => {
    setDeployServicesCloudHandleForTests(null);
    try {
      const now = Date.now();
      await Promise.all([
        storeDeployServiceRecord({ serviceId: 'srv-l3-a', repo: 'test-user/l3-a', branch: 'main', pairingId: null, createdAtMs: now, updatedAtMs: now, schemaVersion: 1 }),
        storeDeployServiceRecord({ serviceId: 'srv-l3-b', repo: 'test-user/l3-b', branch: 'main', pairingId: null, createdAtMs: now, updatedAtMs: now, schemaVersion: 1 }),
      ]);
      const raw = await fs.readFile(path.join(TMP_DIR, 'data', 'deploy-services.json'), 'utf-8');
      const parsed = JSON.parse(raw) as Record<string, Record<string, unknown>>;
      const ids = Object.values(parsed).map((r) => r.serviceId);
      assert.ok(ids.includes('srv-l3-a'), 'the first concurrent store must survive');
      assert.ok(ids.includes('srv-l3-b'), 'the second concurrent store must survive');
      // And concurrent deletes of different keys both apply.
      await Promise.all([
        deleteDeployServiceRecord('test-user/l3-a', 'main', null),
        deleteDeployServiceRecord('test-user/l3-b', 'main', null),
      ]);
      const rawAfter = await fs.readFile(path.join(TMP_DIR, 'data', 'deploy-services.json'), 'utf-8');
      const parsedAfter = JSON.parse(rawAfter) as Record<string, Record<string, unknown>>;
      const idsAfter = Object.values(parsedAfter).map((r) => r.serviceId);
      assert.ok(!idsAfter.includes('srv-l3-a'), 'the first concurrent delete must apply');
      assert.ok(!idsAfter.includes('srv-l3-b'), 'the second concurrent delete must apply');
    } finally {
      setDeployServicesCloudHandleForTests({ db: fakeDb as unknown as Firestore, uid: 'test-uid' });
    }
  });

  // --- L1: the 50-job cap never evicts an in-flight deploy. ------------
  // Runs last: the 52 hanging deploys stay in-flight (their push fetch
  // never resolves, but creates no timers, so the process still exits).
  await check('L1: 52 concurrent in-flight deploys are all still tracked, guards held', async () => {
    setEnv('RENDER_API_KEY', TEST_API_KEY);
    setEnv('RENDER_DEPLOY_HOOK_URL', undefined);
    serviceList = [];
    hangPush = true;
    clearDeployJobsForTests();
    const started: Array<{ id: string; guardKey?: string }> = [];
    for (let i = 0; i < 52; i++) {
      const job = await startDeploy({ sessionId: 'session_test', repo: `test-user/cap-shop-${i}`, pairingId: OWNER_PAIRING });
      started.push(job);
    }
    // The old hard cap left 50 here (oldest evicted, guard dropped);
    // the fix keeps all 52 — every one still running.
    assert.strictEqual(deployJobsCountForTests(), 52, 'no in-flight job may be evicted by the cap');
    for (const job of started) {
      assert.ok(getDeployJob(job.id), `in-flight job ${job.id} must still be tracked`);
      assert.ok(job.guardKey, 'each job must carry its guard key');
      assert.strictEqual(
        deployInFlightGuardForTests(job.guardKey),
        job.id,
        `the guard for in-flight job ${job.id} must still be held`,
      );
    }
    // hangPush stays true: these 52 bodies stay hung on the stubbed
    // fetch (a never-resolving promise creates no handles, so the
    // process still exits). Flipping it back would let late-running
    // bodies proceed on the real fetch during cleanup and write into
    // the tmp dir while it is being removed.
  });
} finally {
  // Remove the tmp dir FIRST, while the fetch stub and the fake
  // Firestore override are still installed: the hanging L1/L2 bodies
  // can only progress on the stub (where they hang forever), so
  // nothing can write into the tmp dir mid-removal. Restoring the real
  // fetch / nulling the override first let a late-running body proceed
  // on the network and persist a job into data/ while rm was running
  // (ENOTEMPTY).
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  globalThis.fetch = realFetch;
  setDeployServicesCloudHandleForTests(null);
  for (const [k, v] of Object.entries(savedEnv)) setEnv(k, v);
}

if (failures.length > 0) {
  console.error(`r2p1-s10-deploy-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r2p1-s10-deploy-fixes: all ${String(checks)} checks passed`);
