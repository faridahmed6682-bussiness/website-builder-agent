// Fully-auto Render deploy per repo (Feature A).
//
// Run: npx tsx server/agent/__tests__/test-render-auto-deploy.ts
// Exit 0 on pass, non-zero on failure.
//
// No live GitHub or Render needed: global fetch is stubbed for both the
// GitHub API (Octokit push) and the Render API, Firestore is an
// in-memory fake injected via setDeployServicesCloudHandleForTests, and
// the JSON-fallback cases run in a temp cwd with a real projects/ dir.
//
// Cases (DESIGN.md): create path (service created, record stored, first
// deployId polled to live); second deploy for the same repo reuses the
// stored serviceId and triggers with the pushed commit SHA (no second
// create); a different repo creates a second service; missing API key +
// no env hook falls back to `setup-needed`; API create failure surfaces
// as job `error` (no fake live); deployStatus is repo-aware; the
// data/deploy-services.json fallback stores + reports records.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const TEST_API_KEY = 'rnd_test-fake-render-api-key';
const TEST_GITHUB_TOKEN = 'ghp_test-fake-github-token';
const PUSHED_COMMIT_SHA = 'commit-sha-abc123';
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
// project from process.cwd()/projects/<sessionId> (S18-H6: the shared
// projects/ root is no longer a deploy source), and the
// deploy-services.json fallback lives under process.cwd()/data. chdir
// BEFORE importing deployService: its data path is resolved at module
// load (same as githubAuth.ts).
const ORIGINAL_CWD = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-render-auto-deploy-'));
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_test'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_test', 'index.html'), '<!doctype html><title>test</title>\n', 'utf-8');
process.chdir(TMP_DIR);

const {
  deleteDeployServiceRecord,
  deployStatus,
  findDeployServiceRecordForRepo,
  deployServiceDocKey,
  getDeployJob,
  getDeployServiceRecord,
  setDeployServicesCloudHandleForTests,
  startDeploy,
  storeDeployServiceRecord,
} = await import('../deployService.ts');
const { registerPairing, resetPairingRegistryForTests, setPairingRegistryFileForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');
// C1b: deploys push with the env token, which is owner-pairing-only —
// the ambient deploy legs run as a recorded owner pairing.
const OWNER_PAIRING = 'dd'.repeat(16);
setPairingRegistryFileForTests(path.join(TMP_DIR, 'data', 'pairings.json'));
setPairingRegistryMirrorForTests(null);
registerPairing(OWNER_PAIRING);
const { getOwnerId } = await import('../renderApi.ts');
import type { Firestore } from 'firebase-admin/firestore';

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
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
// deployServices scan deployStatus uses).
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
// fetch stub: GitHub API (Octokit push) + Render API. Every call is
// recorded so the tests can assert exactly which Render calls happened.
// ---------------------------------------------------------------------------
interface RecordedCall {
  method: string;
  url: string;
  body: unknown;
}
const renderCalls: RecordedCall[] = [];
let creates = 0;
/** R2-P3-S10-L2: the real Render GET /services/{id} returns the
 * linked repo+branch, and stored-service reuse now requires that
 * confirmation — track created services so the stub answers with
 * the real shape instead of an unconfirmable one. */
const createdServices = new Map<string, { repo: string; branch: string }>();
let createShouldFail = false;
/** S10-M1 pin: when true the Render service LIST answers 404, so
 * findRenderServiceByName must throw instead of reading it as "no
 * service exists". */
let listShouldFail = false;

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
/** VER-M3: HTTP status the live probe (GET the service URL) answers. */
let probeStatus = 200;
globalThis.fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  const body = parseBody(init);

  // ---- Render API ----
  if (url.startsWith('https://api.render.com/v1/')) {
    renderCalls.push({ method, url, body });
    if (url === 'https://api.render.com/v1/owners' && method === 'GET') {
      // C2 (2026-12-02): the REAL shape is a top-level ARRAY of
      // { owner: { id, type, ... }, cursor } — the old stub returned
      // { owners: [...] }, a shape the API never returns, so the suite
      // passed while production always threw. Team workspace listed
      // first on purpose: getOwnerId must prefer the user owner.
      return Promise.resolve(jsonResponse(200, [
        { owner: { id: 'tea-9', type: 'team', name: 'team-ws' }, cursor: 'c1' },
        { owner: { id: 'own-1', type: 'user', name: 'test' }, cursor: 'c2' },
      ]));
    }
    if (url === 'https://api.render.com/v1/services' && method === 'POST') {
      creates += 1;
      if (createShouldFail) {
        return Promise.resolve(jsonResponse(401, { message: 'Bad API key' }));
      }
      const id = creates === 1 ? 'srv-first' : 'srv-second';
      const repoBody = (body as Record<string, unknown> | undefined) || {};
      const repoUrl = typeof repoBody.repo === 'string' ? repoBody.repo : '';
      const slug = repoUrl.split('/').pop() || 'site';
      createdServices.set(id, { repo: repoUrl, branch: typeof repoBody.branch === 'string' ? repoBody.branch : 'main' });
      return Promise.resolve(
        jsonResponse(201, {
          service: { id, serviceDetails: { url: `https://${slug}.onrender.com` } },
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
    // Merge fix (audit triage): slice 10 M1 made a Render service-list
    // failure throw instead of returning null, so the stub must answer
    // the list call — without this branch it fell through to the
    // stub 404 and every create-path deploy errored. The first list
    // request is exactly /services?limit=100 (renderApi.ts).
    if (url === 'https://api.render.com/v1/services?limit=100' && method === 'GET') {
      if (listShouldFail) return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
      return Promise.resolve(jsonResponse(200, []));
    }
    const serviceMatch = url.match(/^https:\/\/api\.render\.com\/v1\/services\/([^/]+)$/);
    if (serviceMatch && method === 'GET') {
      const known = createdServices.get(serviceMatch[1]);
      return Promise.resolve(
        jsonResponse(200, { service: { id: serviceMatch[1], repo: known?.repo, branch: known?.branch, serviceDetails: { url: 'https://fallback.onrender.com' } } }),
      );
    }
    return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
  }

  // ---- GitHub API (Octokit) ----
  if (url.startsWith('https://api.github.com/')) {
    if (url === 'https://api.github.com/user' && method === 'GET') {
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
  // service URL once. Answered from probeStatus (default 200).
  if (/^https:\/\/[A-Za-z0-9-]+\.onrender\.com\/?$/.test(url)) {
    return Promise.resolve(jsonResponse(probeStatus, { ok: probeStatus === 200 }));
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

function renderCallsOf(method: string, urlPart: string): RecordedCall[] {
  return renderCalls.filter((c) => c.method === method && c.url.includes(urlPart));
}

/** Service-create calls only (the trigger URL also contains /v1/services). */
function createCalls(): RecordedCall[] {
  return renderCalls.filter((c) => c.method === 'POST' && c.url === 'https://api.render.com/v1/services');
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
  await check('create path: service created, record stored, first deploy polled to live', async () => {
    setEnv('RENDER_API_KEY', TEST_API_KEY);
    setEnv('RENDER_DEPLOY_HOOK_URL', undefined);
    renderCalls.length = 0;
    creates = 0;
    const job = await startDeploy({ sessionId: 'session_test', repo: 'test-user/my-shop', pairingId: OWNER_PAIRING });
    const done = await waitForTerminal(job.id);
    assert.strictEqual(done.stage, 'live', `expected live, got ${done.stage}: ${done.error || done.message}`);
    assert.strictEqual(done.liveUrl, 'https://my-shop.onrender.com');
    const created = createCalls();
    assert.strictEqual(created.length, 1, 'exactly one service create');
    const createBody = created[0]?.body as Record<string, unknown>;
    assert.strictEqual(createBody.type, 'static_site');
    assert.strictEqual(createBody.repo, 'https://github.com/test-user/my-shop');
    assert.strictEqual(createBody.branch, 'main');
    assert.strictEqual(createBody.autoDeployTrigger, 'off');
    assert.strictEqual(createBody.ownerId, 'own-1');
    const details = createBody.serviceDetails as Record<string, unknown>;
    assert.strictEqual(details.publishPath, '.');
    assert.strictEqual(renderCallsOf('POST', '/deploys').length, 0, 'no trigger call on first deploy');
    const record = await getDeployServiceRecord('test-user/my-shop', 'main', OWNER_PAIRING);
    assert.ok(record, 'record stored');
    assert.strictEqual(record.serviceId, 'srv-first');
    assert.strictEqual(record.repo, 'test-user/my-shop');
    assert.strictEqual(record.branch, 'main');
    assert.strictEqual(record.serviceUrl, 'https://my-shop.onrender.com');
    assert.strictEqual(record.schemaVersion, 1);
  });

  await check('second deploy reuses serviceId and triggers with the pushed commit SHA', async () => {
    const before = renderCalls.length;
    const job = await startDeploy({ sessionId: 'session_test', repo: 'test-user/my-shop', pairingId: OWNER_PAIRING });
    const done = await waitForTerminal(job.id);
    assert.strictEqual(done.stage, 'live', `expected live, got ${done.stage}: ${done.error || done.message}`);
    assert.strictEqual(createCalls().length, 1, 'no second create');
    const triggers = renderCalls.slice(before).filter((c) => c.method === 'POST' && c.url.includes('/deploys'));
    assert.strictEqual(triggers.length, 1, 'exactly one trigger call');
    assert.strictEqual(triggers[0]?.url, 'https://api.render.com/v1/services/srv-first/deploys');
    const triggerBody = triggers[0]?.body as Record<string, unknown>;
    assert.strictEqual(triggerBody.commitId, PUSHED_COMMIT_SHA);
  });

  await check('different repo creates a second service', async () => {
    const job = await startDeploy({ sessionId: 'session_test', repo: 'test-user/other-shop', pairingId: OWNER_PAIRING });
    const done = await waitForTerminal(job.id);
    assert.strictEqual(done.stage, 'live', `expected live, got ${done.stage}: ${done.error || done.message}`);
    assert.strictEqual(createCalls().length, 2, 'second create for the new repo');
    const record = await getDeployServiceRecord('test-user/other-shop', 'main', OWNER_PAIRING);
    assert.ok(record, 'second record stored');
    assert.strictEqual(record.serviceId, 'srv-second');
    const first = await getDeployServiceRecord('test-user/my-shop', 'main', OWNER_PAIRING);
    assert.ok(first, 'first record still stored');
    assert.strictEqual(first.serviceId, 'srv-first', 'first record untouched');
  });

  await check('deployStatus is repo-aware', async () => {
    setEnv('RENDER_DEPLOY_HOOK_URL', undefined);
    const mine = await deployStatus({ repo: 'test-user/my-shop', pairingId: OWNER_PAIRING });
    assert.strictEqual(mine.deployHookConfigured, true);
    assert.strictEqual(mine.renderApiConfigured, true);
    const other = await deployStatus({ repo: 'test-user/no-such-repo', pairingId: OWNER_PAIRING });
    assert.strictEqual(other.deployHookConfigured, false);
    const noRepo = await deployStatus({ pairingId: OWNER_PAIRING });
    assert.strictEqual(noRepo.deployHookConfigured, false);
    setEnv('RENDER_DEPLOY_HOOK_URL', 'https://api.render.com/deploy/srv-x?key=test');
    const hook = await deployStatus({ repo: 'test-user/no-such-repo', pairingId: OWNER_PAIRING });
    assert.strictEqual(hook.deployHookConfigured, true, 'env hook still counts');
    setEnv('RENDER_DEPLOY_HOOK_URL', undefined);
  });

  await check('missing API key + no env hook falls back to setup-needed', async () => {
    setEnv('RENDER_API_KEY', undefined);
    setEnv('RENDER_DEPLOY_HOOK_URL', undefined);
    const job = await startDeploy({ sessionId: 'session_test', repo: 'test-user/no-key-shop', pairingId: OWNER_PAIRING });
    const done = await waitForTerminal(job.id);
    assert.strictEqual(done.stage, 'setup-needed');
    assert.ok(done.setupNeeded && done.setupNeeded.length > 0, 'setup steps present');
    setEnv('RENDER_API_KEY', TEST_API_KEY);
  });

  await check('API create failure surfaces as job error (no fake live)', async () => {
    createShouldFail = true;
    try {
      const job = await startDeploy({ sessionId: 'session_test', repo: 'test-user/broken-shop', pairingId: OWNER_PAIRING });
      const done = await waitForTerminal(job.id);
      assert.strictEqual(done.stage, 'error');
      assert.ok((done.error || '').includes('401'), `error should carry the Render status, got: ${done.error || ''}`);
      assert.strictEqual(done.liveUrl, undefined);
      const record = await getDeployServiceRecord('test-user/broken-shop', 'main');
      assert.strictEqual(record, null, 'no record stored on failed create');
    } finally {
      createShouldFail = false;
    }
  });

  await check('S10-M1: Render service-list failure errors the job instead of creating a duplicate', async () => {
    listShouldFail = true;
    const createsBefore = createCalls().length;
    try {
      const job = await startDeploy({ sessionId: 'session_test', repo: 'test-user/list-fail-shop', pairingId: OWNER_PAIRING });
      const done = await waitForTerminal(job.id);
      assert.strictEqual(done.stage, 'error');
      assert.ok((done.error || '').includes('Could not list Render services'), `error should name the list failure, got: ${done.error || ''}`);
      assert.strictEqual(done.liveUrl, undefined);
      assert.strictEqual(createCalls().length, createsBefore, 'no service create on a list failure');
      const record = await getDeployServiceRecord('test-user/list-fail-shop', 'main');
      assert.strictEqual(record, null, 'no record stored on failed list');
    } finally {
      listShouldFail = false;
    }
  });

  await check('getOwnerId: real array shape, user owner preferred over a team listed first', async () => {
    setEnv('RENDER_OWNER_ID', undefined);
    const id = await getOwnerId(TEST_API_KEY, globalThis.fetch);
    assert.strictEqual(id, 'own-1', 'must pick the user owner, not the first-listed team');
  });

  await check('getOwnerId: team-only list fails loudly instead of deploying into a team workspace', async () => {
    setEnv('RENDER_OWNER_ID', undefined);
    const teamOnlyFetch = (): Promise<Response> => Promise.resolve(jsonResponse(200, [
      { owner: { id: 'tea-9', type: 'team', name: 'team-ws' }, cursor: 'c1' },
    ]));
    await assert.rejects(
      () => getOwnerId(TEST_API_KEY, teamOnlyFetch),
      /no user workspace/,
    );
  });

  await check('getOwnerId: empty list throws (never silently proceeds)', async () => {
    setEnv('RENDER_OWNER_ID', undefined);
    const emptyFetch = (): Promise<Response> => Promise.resolve(jsonResponse(200, []));
    await assert.rejects(
      () => getOwnerId(TEST_API_KEY, emptyFetch),
      /no user workspace/,
    );
  });

  await check('getOwnerId: RENDER_OWNER_ID env is verified against /owners (R3-L3)', async () => {
    // A user-type id in the list is accepted — but /owners IS called now
    // to verify it (the old code returned the env value unchecked, so a
    // team id silently defeated the user-workspace guard).
    setEnv('RENDER_OWNER_ID', 'own-1');
    const ownersBefore = renderCalls.filter((c) => c.url === 'https://api.render.com/v1/owners').length;
    const id = await getOwnerId(TEST_API_KEY, globalThis.fetch);
    assert.strictEqual(id, 'own-1');
    assert.ok(
      renderCalls.filter((c) => c.url === 'https://api.render.com/v1/owners').length > ownersBefore,
      '/owners must be called to verify the env id (R3-L3)',
    );
    // A team id is refused.
    setEnv('RENDER_OWNER_ID', 'tea-9');
    await assert.rejects(() => getOwnerId(TEST_API_KEY, globalThis.fetch), /not a user workspace/);
    // An id that is not in the list at all is refused too.
    setEnv('RENDER_OWNER_ID', 'own-unknown');
    await assert.rejects(() => getOwnerId(TEST_API_KEY, globalThis.fetch), /was not found/);
    setEnv('RENDER_OWNER_ID', undefined);
  });

  await check('JSON fallback stores + reports the record when Firestore is not configured', async () => {
    setDeployServicesCloudHandleForTests(null);
    try {
      const job = await startDeploy({ sessionId: 'session_test', repo: 'test-user/json-shop', pairingId: OWNER_PAIRING });
      const done = await waitForTerminal(job.id);
      assert.strictEqual(done.stage, 'live', `expected live, got ${done.stage}: ${done.error || done.message}`);
      const raw = await fs.readFile(path.join(TMP_DIR, 'data', 'deploy-services.json'), 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      assert.ok(parsed && typeof parsed === 'object', 'fallback file written');
      // S18-H6: doc keys are (pairing, repo, branch) — the pairing
      // segment comes first, so this owner-pairing record is keyed
      // under the owner pairing. R2-P2-S10-L7: the key also carries
      // a hash of the raw identity (sanitised segments alone
      // collided), so compute it instead of hardcoding the format.
      const key = deployServiceDocKey('test-user/json-shop', 'main', OWNER_PAIRING);
      const stored = (parsed as Record<string, Record<string, unknown>>)[key];
      assert.ok(stored, `record under key ${key}`);
      assert.strictEqual(typeof stored.serviceId, 'string');
      const status = await deployStatus({ repo: 'test-user/json-shop', pairingId: OWNER_PAIRING });
      assert.strictEqual(status.deployHookConfigured, true, 'status reads the JSON fallback record');
    } finally {
      setDeployServicesCloudHandleForTests({ db: fakeDb as unknown as Firestore, uid: 'test-uid' });
    }
  });

  // --- R1 L7: a bare repo name matching two owners is ambiguous.
  await check('R1 L7: bare repo name matching two owners returns null (ambiguous)', async () => {
    await storeDeployServiceRecord({ serviceId: 'srv-alice', repo: 'alice/my-shop', branch: 'main', pairingId: null, createdAtMs: 1, updatedAtMs: 1, schemaVersion: 1 });
    await storeDeployServiceRecord({ serviceId: 'srv-bob', repo: 'bob/my-shop', branch: 'main', pairingId: null, createdAtMs: 2, updatedAtMs: 2, schemaVersion: 1 });
    const ambiguous = await findDeployServiceRecordForRepo('my-shop');
    assert.strictEqual(ambiguous, null, 'bare name with two owners must be ambiguous, not first-match');
    const status = await deployStatus({ repo: 'my-shop', pairingId: OWNER_PAIRING });
    assert.strictEqual(status.deployHookConfigured, false, 'ambiguous bare name must not claim a hook is configured');
    // The full owner/repo still resolves exactly.
    const alice = await findDeployServiceRecordForRepo('alice/my-shop');
    assert.ok(alice, 'exact owner/repo must resolve');
    assert.strictEqual(alice.serviceId, 'srv-alice');
    const bob = await findDeployServiceRecordForRepo('bob/my-shop');
    assert.ok(bob, 'exact owner/repo must resolve');
    assert.strictEqual(bob.serviceId, 'srv-bob');
  });

  await check('R1 L7: bare repo name with exactly one owner still resolves', async () => {
    await storeDeployServiceRecord({ serviceId: 'srv-carol', repo: 'carol/solo-shop', branch: 'main', pairingId: null, createdAtMs: 3, updatedAtMs: 3, schemaVersion: 1 });
    const only = await findDeployServiceRecordForRepo('solo-shop');
    assert.ok(only, 'single suffix match must still resolve');
    assert.strictEqual(only.serviceId, 'srv-carol');
    const status = await deployStatus({ repo: 'solo-shop', pairingId: OWNER_PAIRING });
    assert.strictEqual(status.deployHookConfigured, true, 'single match must report the hook configured');
  });

  // --- R2 M2: a legacy (pre-pairing) record is visible to a re-paired
  // owner pairing — same ownerMatches rule as facts/usage — and the
  // owner pairing can delete the orphaned legacy record.
  await check('R2 M2: legacy deploy record resolves for an owner pairing, stays hidden from a foreign pairing', async () => {
    // No cloud mirror in this test — the registry is file-only under tmp.
    setPairingRegistryMirrorForTests(null);
    // Fresh registry file: OWNER_PAIRING above already claimed
    // ownership in the first file, and this check needs its own
    // first-registration owner.
    setPairingRegistryFileForTests(path.join(TMP_DIR, 'data', 'pairings-r2m2.json'));
    resetPairingRegistryForTests();
    // First registration claims ownership; the second pairing is foreign.
    registerPairing('pairing-owner');
    registerPairing('pairing-b');
    // Legacy record: stored before pairing stamps (pairingId null).
    await storeDeployServiceRecord({ serviceId: 'srv-legacy', repo: 'owner/legacy-shop', branch: 'main', pairingId: null, createdAtMs: 1, updatedAtMs: 1, schemaVersion: 1 });
    const asOwner = await getDeployServiceRecord('owner/legacy-shop', 'main', 'pairing-owner');
    assert.ok(asOwner, 're-paired owner pairing must see the legacy record');
    assert.strictEqual(asOwner.serviceId, 'srv-legacy');
    const asForeign = await getDeployServiceRecord('owner/legacy-shop', 'main', 'pairing-b');
    assert.strictEqual(asForeign, null, 'foreign pairing must not see the legacy record');
    const found = await findDeployServiceRecordForRepo('owner/legacy-shop', 'pairing-owner');
    assert.ok(found, 'repo scan must find the legacy record for the owner pairing');
    assert.strictEqual(found.serviceId, 'srv-legacy');
    const status = await deployStatus({ repo: 'owner/legacy-shop', pairingId: 'pairing-owner' });
    assert.strictEqual(status.deployHookConfigured, true, 'deployStatus must report the hook configured for the owner pairing');
    const statusForeign = await deployStatus({ repo: 'owner/legacy-shop', pairingId: 'pairing-b' });
    assert.strictEqual(statusForeign.deployHookConfigured, false, 'deployStatus must not report the hook for a foreign pairing');
    // A re-paired owner can clean up the orphaned legacy record.
    assert.strictEqual(await deleteDeployServiceRecord('owner/legacy-shop', 'main', 'pairing-owner'), true, 'owner delete must succeed');
    assert.strictEqual(await getDeployServiceRecord('owner/legacy-shop', 'main'), null, 'legacy record must be gone for the legacy caller too');
    assert.strictEqual(await getDeployServiceRecord('owner/legacy-shop', 'main', 'pairing-owner'), null, 'legacy record must be gone for the owner pairing too');
    // Pre-pairing key format (written before pairing segments existed,
    // no pairing segment at all): the owner pairing resolves it through
    // the same fallback, a foreign pairing never does.
    fakeDb.store.set('nexus_users/test-uid/deployServices/owner__old-shop__main', { serviceId: 'srv-old', repo: 'owner/old-shop', branch: 'main', pairingId: null, createdAtMs: 1, updatedAtMs: 1, schemaVersion: 1 });
    const oldAsOwner = await getDeployServiceRecord('owner/old-shop', 'main', 'pairing-owner');
    assert.ok(oldAsOwner, 're-paired owner pairing must see the pre-pairing-key record');
    assert.strictEqual(oldAsOwner.serviceId, 'srv-old');
    assert.strictEqual(await getDeployServiceRecord('owner/old-shop', 'main', 'pairing-b'), null, 'foreign pairing must not see the pre-pairing-key record');
  });

  // --- R2 M2 (file fallback): the same legacy visibility holds when
  // Firestore is not configured and records live only in
  // data/deploy-services.json.
  await check('R2 M2: legacy deploy record resolves for an owner pairing from the JSON fallback', async () => {
    setDeployServicesCloudHandleForTests(null);
    try {
      await storeDeployServiceRecord({ serviceId: 'srv-legacy-file', repo: 'owner/legacy-file-shop', branch: 'main', pairingId: null, createdAtMs: 1, updatedAtMs: 1, schemaVersion: 1 });
      const asOwner = await getDeployServiceRecord('owner/legacy-file-shop', 'main', 'pairing-owner');
      assert.ok(asOwner, 're-paired owner pairing must see the legacy file record');
      assert.strictEqual(asOwner.serviceId, 'srv-legacy-file');
      const asForeign = await getDeployServiceRecord('owner/legacy-file-shop', 'main', 'pairing-b');
      assert.strictEqual(asForeign, null, 'foreign pairing must not see the legacy file record');
      assert.strictEqual(await deleteDeployServiceRecord('owner/legacy-file-shop', 'main', 'pairing-owner'), true, 'owner delete must succeed on the file fallback');
      assert.strictEqual(await getDeployServiceRecord('owner/legacy-file-shop', 'main', 'pairing-owner'), null, 'legacy file record must be gone after the owner delete');
    } finally {
      setDeployServicesCloudHandleForTests({ db: fakeDb as unknown as Firestore, uid: 'test-uid' });
    }
  });
} finally {
  globalThis.fetch = realFetch;
  setDeployServicesCloudHandleForTests(null);
  for (const [k, v] of Object.entries(savedEnv)) setEnv(k, v);
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`render-auto-deploy: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`render-auto-deploy: all ${String(checks)} checks passed`);
