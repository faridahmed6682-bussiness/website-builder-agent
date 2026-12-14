// Final audit Round 3 — deploy chain (slice 02): R3-L1 / R3-L2 / R3-L3
// + L-R2-2 … L-R2-13.
//
// Run: npx tsx server/agent/__tests__/test-r3-deploy-chain.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services: global fetch is stubbed for the GitHub API (Octokit
// push) and the Render API; Firestore is an in-memory fake injected via
// setDeployServicesCloudHandleForTests / setCloudHandleForTests;
// deploy-service records for the file cases live in the temp cwd's
// data/deploy-services.json. Every check is a NEGATIVE CONTROL — it
// FAILS on the old behaviour and passes only with the fix.
//
//   R3-L1  a Firestore-success store/delete drops the stale local file
//          copy, so a deleted record cannot resurrect via the M-R2-2
//          fallback (and the fallback itself still re-stores a genuine
//          file-only record exactly once — no write loop).
//   R3-L2  service names are lowercased and derived from the canonical
//          pushed repoFull; name matching is case-insensitive, so a
//          re-attach cannot miss on owner/repo case alone. Legacy
//          repo-only names still re-attach (incl. a case variant).
//   R3-L3  RENDER_OWNER_ID is verified against GET /v1/owners — a team
//          id or an unknown id is refused instead of silently winning.
//   L-R2-2 checkRenderService returns repo/branch and the reuse path
//          drops a stored record whose service points at another repo.
//   L-R2-3 a listed service with NO repo is verified via GET before
//          re-attach; an unverifiable candidate does not match.
//   L-R2-4 the DeployButton steady-state tick (and the post-start
//          fetch) check r.ok and stop polling with an explanation.
//   L-R2-5 the repo-create 403/404 message is neutral about the token
//          kind (no more "GitHub App installation tokens" assumption).
//   L-R2-6 apiCall retries 429 + 5xx honouring Retry-After, and 403
//          only when it is a rate limit — a plain 403 fails at once.
//   L-R2-7 owner/repo/branch are validated like the sync route, and a
//          createRef 422 reports branch creation (not non-fast-forward).
//   L-R2-8 findDeployServiceRecordForRepo matches a bare repo name as
//          a suffix, case-insensitively.
//   L-R2-9 storeGitHubToken rejects a token whose x-oauth-scopes
//          provably lack `repo` (and so does the env-token status path).
//   L-R2-10 the GITHUB_TOKEN env fallback is legacy-pairing only.
//   L-R2-11 concurrent OAuth state persists lose no state and leave a
//          parseable states file.
//   L-R2-12 a remote Host with no APP_URL / RENDER_EXTERNAL_URL is
//          refused instead of building the callback URL from it.
//   L-R2-13 pollRenderDeploy ends early as `failed` on persistent
//          non-OK responses instead of polling the full 5 minutes.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SERVER_AUTH_TOKEN = 'test-server-token-r3';
process.env.GITHUB_TOKEN = 'ghp_test-env-token-r3';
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
process.env.RENDER_OWNER_ID = '';
process.env.APP_URL = '';
process.env.RENDER_EXTERNAL_URL = '';
process.env.GITHUB_OAUTH_CLIENT_ID = '';
process.env.GITHUB_OAUTH_CLIENT_SECRET = '';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r3-deploy-chain-'));
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_test'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_test', 'index.html'), '<!doctype html><title>test</title>\n', 'utf-8');
process.chdir(TMP_DIR);

const {
  deployServiceDocKey,
  getDeployJob,
  getDeployServiceRecord,
  storeDeployServiceRecord,
  deleteDeployServiceRecord,
  findDeployServiceRecordForRepo,
  setDeployServicesCloudHandleForTests,
  startDeploy,
  deriveRenderServiceNames,
  pollRenderDeploy,
  isValidRepoPart,
  isValidBranchName,
} = await import('../deployService.ts');
const { findRenderServiceByName, checkRenderService, getOwnerId } = await import('../renderApi.ts');
const { ensureRepo, pushFilesToGitHub } = await import('../githubPush.ts');
const {
  storeGitHubToken,
  getGitHubToken,
  getGitHubConnection,
  newOAuthState,
  consumeOAuthStateOwner,
  getOAuthCallbackUrl,
  setCloudHandleForTests,
} = await import('../githubAuth.ts');
// C1b: full deploys below push with the env token, which is now
// owner-pairing-only — they run as a recorded owner pairing
// (isolated registry in the temp cwd; first registration = owner).
const OWNER_PAIRING = 'dd'.repeat(16);
const { registerPairing, setPairingRegistryFileForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');
setPairingRegistryFileForTests(path.join(TMP_DIR, 'data', 'pairings.json'));
setPairingRegistryMirrorForTests(null);
registerPairing(OWNER_PAIRING);
import type { Firestore } from 'firebase-admin/firestore';
import type { Octokit } from 'octokit';
import type { DeployServiceRecord } from '../deployService.ts';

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

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
  });
}

// ---------------------------------------------------------------------------
// In-memory fake Firestore (doc get/set/delete + collection get), with a
// log of every set path so the no-loop fallback can be proven to write
// exactly once.
// ---------------------------------------------------------------------------
const firestoreSetLog: string[] = [];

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
    firestoreSetLog.push(this.path);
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
const fakeHandle = { db: fakeDb as unknown as Firestore, uid: 'test-uid' };
setDeployServicesCloudHandleForTests(fakeHandle);
setCloudHandleForTests(fakeHandle);

// ---------------------------------------------------------------------------
// fetch stub: Render API + GitHub API (Octokit), behaviour switches per
// check. Every Render call is recorded.
// ---------------------------------------------------------------------------
interface RecordedCall { method: string; url: string; body: unknown }
const renderCalls: RecordedCall[] = [];
const triggerLog: string[] = [];
const createdServiceNames: string[] = [];

const behaviour = {
  /** GET /v1/owners list. */
  owners: [
    { owner: { id: 'tea-9', type: 'team', name: 'team-ws' }, cursor: 'c1' },
    { owner: { id: 'own-1', type: 'user', name: 'test' }, cursor: 'c2' },
  ] as unknown[],
  /** GET /v1/services/<id>: service body, or 'missing' for 404. */
  serviceById: new Map<string, Record<string, unknown> | 'missing'>(),
  /** GET /v1/services?limit=100 list items. */
  serviceList: [] as Array<Record<string, unknown>>,
  /** GET /v1/services/<id>/deploys/<dep> poll outcome. */
  poll: 'live' as 'live' | 'build_failed' | '404' | '500' | 'running',
  /** VER-M3: HTTP status the live probe (GET the service URL) answers. */
  probeStatus: 200,
  /** GitHub: repos.get outcome. */
  repoGet: 'missing' as 'missing' | 'exists',
  /** GitHub: login returned by GET /user. */
  ghLogin: 'alice',
  /** GitHub: x-oauth-scopes header on GET /user (null = absent). */
  ghScopes: null as string | null,
  /** GitHub: getRef heads/<branch> sha, or 404 when absent. */
  refs: new Map<string, string>(),
  /** GitHub: createRef / updateRef status. */
  createRefStatus: 201,
  updateRefStatus: 200,
};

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
    if (url === 'https://api.render.com/v1/owners' && method === 'GET') {
      return Promise.resolve(jsonResponse(200, behaviour.owners));
    }
    if (url === 'https://api.render.com/v1/services?limit=100' && method === 'GET') {
      return Promise.resolve(jsonResponse(200, behaviour.serviceList.map((s) => ({ service: s }))));
    }
    if (url === 'https://api.render.com/v1/services' && method === 'POST') {
      const name = ((body as Record<string, unknown> | undefined)?.name as string) || 'unnamed';
      createdServiceNames.push(name);
      const id = `srv-created-${String(createdServiceNames.length)}`;
      return Promise.resolve(jsonResponse(201, {
        service: { id, serviceDetails: { url: `https://${name}.onrender.com` } },
        deployId: 'dep-first',
      }));
    }
    const triggerMatch = url.match(/^https:\/\/api\.render\.com\/v1\/services\/([^/]+)\/deploys$/);
    if (triggerMatch && method === 'POST') {
      triggerLog.push(triggerMatch[1]);
      return Promise.resolve(jsonResponse(201, { deploy: { id: 'dep-triggered' } }));
    }
    const pollMatch = url.match(/^https:\/\/api\.render\.com\/v1\/services\/([^/]+)\/deploys\/([^/]+)$/);
    if (pollMatch && method === 'GET') {
      if (behaviour.poll === '404') return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
      if (behaviour.poll === '500') return Promise.resolve(jsonResponse(500, { message: 'Server Error' }));
      if (behaviour.poll === 'build_failed') return Promise.resolve(jsonResponse(200, { deploy: { status: 'build_failed' } }));
      if (behaviour.poll === 'running') return Promise.resolve(jsonResponse(200, { deploy: { status: 'update_in_progress' } }));
      return Promise.resolve(jsonResponse(200, { deploy: { status: 'live' } }));
    }
    const serviceMatch = url.match(/^https:\/\/api\.render\.com\/v1\/services\/([^/]+)$/);
    if (serviceMatch && method === 'GET') {
      const entry = behaviour.serviceById.get(serviceMatch[1]);
      if (entry === undefined || entry === 'missing') return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
      return Promise.resolve(jsonResponse(200, { service: entry }));
    }
    return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
  }

  if (url.startsWith('https://api.github.com/')) {
    if (url === 'https://api.github.com/user' && method === 'GET') {
      return Promise.resolve(jsonResponse(
        200,
        { login: behaviour.ghLogin, avatar_url: 'https://example.invalid/a.png' },
        behaviour.ghScopes === null ? undefined : { 'x-oauth-scopes': behaviour.ghScopes },
      ));
    }
    const repoGet = url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/);
    if (repoGet && method === 'GET') {
      if (behaviour.repoGet === 'missing') return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
      return Promise.resolve(jsonResponse(200, {
        html_url: `https://github.com/${repoGet[1]}/${repoGet[2]}`,
        private: false,
        default_branch: 'main',
      }));
    }
    if (url === 'https://api.github.com/user/repos' && method === 'POST') {
      const name = ((body as Record<string, unknown> | undefined)?.name as string) || 'repo';
      return Promise.resolve(jsonResponse(201, { html_url: `https://github.com/${behaviour.ghLogin}/${name}` }));
    }
    const refGet = url.match(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/git\/ref\/heads(?:%2F|\/)(.+)$/);
    if (refGet && method === 'GET') {
      const branch = decodeURIComponent(refGet[1]);
      const sha = behaviour.refs.get(branch);
      if (!sha) return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
      return Promise.resolve(jsonResponse(200, { object: { sha } }));
    }
    const commitGet = url.match(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/git\/commits\/([^/]+)$/);
    if (commitGet && method === 'GET') {
      return Promise.resolve(jsonResponse(200, { tree: { sha: 'tree-sha-1' } }));
    }
    if (/\/git\/blobs$/.test(url) && method === 'POST') {
      return Promise.resolve(jsonResponse(201, { sha: 'blob-x' }));
    }
    if (/\/git\/trees$/.test(url) && method === 'POST') {
      return Promise.resolve(jsonResponse(201, { sha: 'tree-x' }));
    }
    if (/\/git\/commits$/.test(url) && method === 'POST') {
      return Promise.resolve(jsonResponse(201, {
        sha: 'commit-sha-xyz',
        html_url: `https://github.com/${behaviour.ghLogin}/shop/commit/commit-sha-xyz`,
      }));
    }
    if (/\/git\/refs$/.test(url) && method === 'POST') {
      return Promise.resolve(jsonResponse(behaviour.createRefStatus, behaviour.createRefStatus === 201 ? {} : { message: 'Unprocessable Entity' }));
    }
    const updateRef = url.match(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/git\/refs\/heads(?:%2F|\/)(.+)$/);
    if (updateRef && method === 'PATCH') {
      return Promise.resolve(jsonResponse(behaviour.updateRefStatus, behaviour.updateRefStatus === 200 ? {} : { message: 'Unprocessable Entity' }));
    }
    return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
  }

  // VER-M3: the live probe — Render says "live", startDeploy fetches the
  // service URL once. Answered from behaviour (default 200).
  if (/^https:\/\/[A-Za-z0-9-]+\.onrender\.com\/?$/.test(url)) {
    return Promise.resolve(jsonResponse(behaviour.probeStatus, { ok: behaviour.probeStatus === 200 }));
  }

  return Promise.resolve(jsonResponse(404, { message: 'unexpected URL in test stub' }));
};

async function waitForTerminal(jobId: string): Promise<string> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const job = getDeployJob(jobId);
    if (!job) throw new Error(`deploy job ${jobId} vanished`);
    if (['live', 'triggered', 'setup-needed', 'error'].includes(job.stage)) return job.stage;
    if (Date.now() > deadline) throw new Error(`deploy job ${jobId} still ${job.stage} after 90s`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function writeDeployServicesFile(records: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
  await fs.writeFile(
    path.join(TMP_DIR, 'data', 'deploy-services.json'),
    JSON.stringify(records, null, 2),
    'utf-8',
  );
}

async function readDeployServicesFile(): Promise<Record<string, unknown>> {
  try {
    const raw = await fs.readFile(path.join(TMP_DIR, 'data', 'deploy-services.json'), 'utf-8');
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function setEnv(name: string, value: string | undefined): void {
  process.env[name] = value === undefined ? '' : value;
}

// ---------------------------------------------------------------------------
// R3-L1 — a Firestore-success store/delete drops the stale file copy.
// ---------------------------------------------------------------------------
const STALE_RECORD: DeployServiceRecord = {
  serviceId: 'srv-stale',
  repo: 'carol/shop',
  branch: 'main',
  pairingId: null,
  serviceUrl: 'https://carol-shop.onrender.com',
  createdAtMs: 1700000000000,
  updatedAtMs: 1700000000000,
  schemaVersion: 1,
};

await check('R3-L1: a Firestore-success store drops the stale file copy of the same record', async () => {
  await writeDeployServicesFile({ legacy__carol__shop__main: STALE_RECORD });
  await storeDeployServiceRecord({ ...STALE_RECORD, serviceId: 'srv-fresh' });
  const file = await readDeployServicesFile();
  assert.ok(!('legacy__carol__shop__main' in file), 'stale file copy must be gone after a Firestore-success store');
  assert.ok(!('carol__shop__main' in file), 'legacy-key file copy must be gone too');
  const stored = await getDeployServiceRecord('carol/shop', 'main', null);
  assert.ok(stored);
  assert.equal(stored.serviceId, 'srv-fresh');
});

await check('R3-L1: a deleted record stays deleted — no resurrection from the file', async () => {
  // A stale file copy exists again (as it would after a Firestore outage).
  await writeDeployServicesFile({
    legacy__carol__shop__main: STALE_RECORD,
    carol__shop__main: STALE_RECORD,
  });
  await deleteDeployServiceRecord('carol/shop', 'main', null);
  const file = await readDeployServicesFile();
  assert.ok(!('legacy__carol__shop__main' in file), 'file copy under the pairing key must be gone after delete');
  assert.ok(!('carol__shop__main' in file), 'file copy under the legacy key must be gone after delete');
  // The read right after the delete is the resurrection point: the old
  // code found the stale file copy here and re-stored it to Firestore.
  const record = await getDeployServiceRecord('carol/shop', 'main', null);
  assert.equal(record, null, 'deleted record must stay deleted');
  assert.equal(
    fakeDb.store.get('nexus_users/test-uid/deployServices/legacy__carol__shop__main'),
    undefined,
    'no Firestore doc may have been re-created by the read',
  );
});

await check('R3-L1 (no-loop fallback, M-R2-2 intact): a genuine file-only record is re-stored exactly once', async () => {
  const key = 'legacy__dave__solo__main';
  await writeDeployServicesFile({
    [key]: {
      serviceId: 'srv-file-only',
      repo: 'dave/solo',
      branch: 'main',
      pairingId: null,
      createdAtMs: 1700000000000,
      updatedAtMs: 1700000000000,
      schemaVersion: 1,
    },
  });
  // R2-P2-S10-L7: reconvergence writes the injective key.
  const newKey = deployServiceDocKey('dave/solo', 'main', null);
  const setsBefore = firestoreSetLog.filter((p) => p.endsWith(newKey)).length;
  const first = await getDeployServiceRecord('dave/solo', 'main', null);
  assert.ok(first, 'file-only record must be found');
  assert.equal(first.serviceId, 'srv-file-only');
  const setsAfterFirst = firestoreSetLog.filter((p) => p.endsWith(newKey)).length;
  assert.equal(setsAfterFirst - setsBefore, 1, 'restore must write to Firestore exactly once');
  const second = await getDeployServiceRecord('dave/solo', 'main', null);
  assert.ok(second);
  assert.equal(second.serviceId, 'srv-file-only');
  const setsAfterSecond = firestoreSetLog.filter((p) => p.endsWith(newKey)).length;
  assert.equal(setsAfterSecond, setsAfterFirst, 'the second read must come from Firestore, not write again');
});

// ---------------------------------------------------------------------------
// R3-L2 — case-insensitive service names, canonical repo name.
// ---------------------------------------------------------------------------
await check('R3-L2: deriveRenderServiceNames lowercases owner and repo', () => {
  assert.deepEqual(deriveRenderServiceNames('Alice', 'My-Shop', 'main'), { name: 'alice-my-shop', legacyName: 'my-shop', candidates: ['alice-my-shop', 'my-shop'] });
  assert.deepEqual(deriveRenderServiceNames('ALICE', 'MY-SHOP', 'dev'), { name: 'alice-my-shop-dev', legacyName: 'my-shop-dev', candidates: ['alice-my-shop-dev', 'my-shop-dev'] });
});

await check('R3-L2: findRenderServiceByName matches a differently-cased service name', async () => {
  const listFetch = ((url: string): Promise<Response> => {
    if (url === 'https://api.render.com/v1/services?limit=100') {
      return Promise.resolve(jsonResponse(200, [
        { service: { id: 'srv-mixed', name: 'Alice-My-Shop', type: 'static_site', repo: 'https://github.com/alice/my-shop', branch: 'main' } },
      ]));
    }
    return Promise.resolve(jsonResponse(200, []));
  }) as typeof fetch;
  const found = await findRenderServiceByName(
    'k',
    'alice-my-shop',
    { repoUrl: 'https://github.com/alice/my-shop', branch: 'main' },
    listFetch,
  );
  assert.equal(found?.id, 'srv-mixed', 'a service created as Alice-My-Shop must re-attach for alice-my-shop');
});

await check('R3-L2: legacy repo-only name still re-attaches, incl. a case variant', async () => {
  const listFetch = ((url: string): Promise<Response> => {
    if (url === 'https://api.render.com/v1/services?limit=100') {
      return Promise.resolve(jsonResponse(200, [
        { service: { id: 'srv-legacy', name: 'Shop', type: 'static_site', repo: 'https://github.com/alice/shop', branch: 'main' } },
      ]));
    }
    return Promise.resolve(jsonResponse(200, []));
  }) as typeof fetch;
  const found = await findRenderServiceByName(
    'k',
    ['alice-shop', 'shop'],
    { repoUrl: 'https://github.com/alice/shop', branch: 'main' },
    listFetch,
  );
  assert.equal(found?.id, 'srv-legacy');
  const notFound = await findRenderServiceByName(
    'k',
    ['bob-shop', 'shop'],
    { repoUrl: 'https://github.com/bob/shop', branch: 'main' },
    listFetch,
  );
  assert.equal(notFound, null, 'the legacy name must never re-attach a different owner\'s service');
});

await check('R3-L2: a mixed-case repo deploys under the lowercased canonical service name', async () => {
  behaviour.repoGet = 'missing';
  behaviour.ghLogin = 'alice';
  behaviour.serviceList = [];
  behaviour.poll = 'live';
  createdServiceNames.length = 0;
  const job = await startDeploy({ sessionId: 'session_test', repo: 'alice/My-Shop', pairingId: OWNER_PAIRING });
  const stage = await waitForTerminal(job.id);
  assert.equal(stage, 'live', `deploy: ${getDeployJob(job.id)?.error || stage}`);
  assert.deepEqual(createdServiceNames, ['alice-my-shop'], `service name must come from the canonical pushed repo, got ${JSON.stringify(createdServiceNames)}`);
  const record = await getDeployServiceRecord('alice/My-Shop', 'main', OWNER_PAIRING);
  assert.ok(record, 'record stored under the canonical repo');
  assert.equal(record.serviceId, 'srv-created-1');
});

await check('VER-M3: Render says live but the URL probe 404s — stage is error, not live', async () => {
  behaviour.repoGet = 'missing';
  behaviour.ghLogin = 'alice';
  behaviour.serviceList = [];
  behaviour.poll = 'live';
  behaviour.probeStatus = 404;
  try {
    const job = await startDeploy({ sessionId: 'session_test', repo: 'alice/shop', pairingId: OWNER_PAIRING });
    const stage = await waitForTerminal(job.id);
    assert.equal(stage, 'error', `a 404ing live URL must not be reported live, got ${stage}`);
    const err = getDeployJob(job.id)?.error || '';
    assert.match(err, /onrender\.com/, `error must name the probed URL, got: ${err}`);
    assert.match(err, /404/, `error must name the probe status, got: ${err}`);
  } finally {
    behaviour.probeStatus = 200;
  }
});

// ---------------------------------------------------------------------------
// L-R2-2 — a stored service is re-validated against its repo/branch.
// ---------------------------------------------------------------------------
await check('L-R2-2: checkRenderService returns the service repo and branch', async () => {
  behaviour.serviceById.set('srv-poison', {
    id: 'srv-poison',
    name: 'alice-shop',
    repo: 'https://github.com/mallory/other',
    branch: 'main',
    serviceDetails: { url: 'https://poison.onrender.com' },
  });
  const checkResult = await checkRenderService('k', 'srv-poison', globalThis.fetch);
  assert.equal(checkResult.state, 'exists');
  assert.equal(checkResult.repo, 'https://github.com/mallory/other');
  assert.equal(checkResult.branch, 'main');
});

await check('L-R2-2: a poisoned stored record is NOT reused — it is dropped and the deploy re-creates', async () => {
  await storeDeployServiceRecord({
    serviceId: 'srv-poison',
    repo: 'alice/shop',
    branch: 'main',
    pairingId: null,
    serviceUrl: 'https://poison.onrender.com',
    createdAtMs: 1700000000000,
    updatedAtMs: 1700000000000,
    schemaVersion: 1,
  });
  behaviour.repoGet = 'missing';
  behaviour.ghLogin = 'alice';
  behaviour.serviceList = [];
  behaviour.poll = 'live';
  triggerLog.length = 0;
  createdServiceNames.length = 0;
  const job = await startDeploy({ sessionId: 'session_test', repo: 'alice/shop', pairingId: OWNER_PAIRING });
  const stage = await waitForTerminal(job.id);
  assert.equal(stage, 'live', `deploy: ${getDeployJob(job.id)?.error || stage}`);
  assert.ok(!triggerLog.includes('srv-poison'), `the poisoned service must never be triggered, got ${JSON.stringify(triggerLog)}`);
  assert.equal(createdServiceNames.length, 1, 'a fresh service must be created after the poisoned record is dropped');
  const record = await getDeployServiceRecord('alice/shop', 'main', OWNER_PAIRING);
  assert.ok(record);
  assert.notEqual(record.serviceId, 'srv-poison', 'the stored record must no longer point at the poisoned service');
});

// ---------------------------------------------------------------------------
// R3-L3 — RENDER_OWNER_ID is verified against /owners.
// ---------------------------------------------------------------------------
await check('R3-L3: a user-type RENDER_OWNER_ID is accepted after verification', async () => {
  setEnv('RENDER_OWNER_ID', 'own-1');
  const id = await getOwnerId('k', globalThis.fetch);
  assert.equal(id, 'own-1');
  setEnv('RENDER_OWNER_ID', undefined);
});

await check('R3-L3: a team RENDER_OWNER_ID is refused', async () => {
  setEnv('RENDER_OWNER_ID', 'tea-9');
  await assert.rejects(() => getOwnerId('k', globalThis.fetch), /not a user workspace/);
  setEnv('RENDER_OWNER_ID', undefined);
});

await check('R3-L3: an unknown RENDER_OWNER_ID is refused', async () => {
  setEnv('RENDER_OWNER_ID', 'own-nope');
  await assert.rejects(() => getOwnerId('k', globalThis.fetch), /was not found/);
  setEnv('RENDER_OWNER_ID', undefined);
});

// ---------------------------------------------------------------------------
// L-R2-3 — a listed service with NO repo is verified via GET first.
// ---------------------------------------------------------------------------
await check('L-R2-3: no-repo list item re-attaches when GET confirms the repo', async () => {
  behaviour.serviceList = [{ id: 'srv-norepo', name: 'my-shop', type: 'static_site' }];
  behaviour.serviceById.set('srv-norepo', {
    id: 'srv-norepo',
    name: 'my-shop',
    repo: 'https://github.com/alice/my-shop',
    branch: 'main',
    serviceDetails: { url: 'https://my-shop.onrender.com' },
  });
  const found = await findRenderServiceByName(
    'k',
    'my-shop',
    { repoUrl: 'https://github.com/alice/my-shop', branch: 'main' },
    globalThis.fetch,
  );
  assert.equal(found?.id, 'srv-norepo');
});

await check('L-R2-3: no-repo list item does NOT re-attach when GET shows another repo', async () => {
  behaviour.serviceById.set('srv-norepo', {
    id: 'srv-norepo',
    name: 'my-shop',
    repo: 'https://github.com/bob/my-shop',
    branch: 'main',
  });
  const found = await findRenderServiceByName(
    'k',
    'my-shop',
    { repoUrl: 'https://github.com/alice/my-shop', branch: 'main' },
    globalThis.fetch,
  );
  assert.equal(found, null);
});

await check('L-R2-3: no-repo list item does NOT re-attach when GET cannot confirm any repo', async () => {
  behaviour.serviceById.set('srv-norepo', { id: 'srv-norepo', name: 'my-shop' });
  const found = await findRenderServiceByName(
    'k',
    'my-shop',
    { repoUrl: 'https://github.com/alice/my-shop', branch: 'main' },
    globalThis.fetch,
  );
  assert.equal(found, null);
  behaviour.serviceList = [];
  behaviour.serviceById.delete('srv-norepo');
});

// ---------------------------------------------------------------------------
// L-R2-4 — DeployButton steady-state tick checks r.ok (static audit,
// same pattern as test-r2-client-ui.ts).
// ---------------------------------------------------------------------------
{
  const deploySrc = fsSync.readFileSync(path.join(HERE, '../../../src/components/DeployButton.tsx'), 'utf-8');
  await check('L-R2-4: the steady-state tick checks r.ok and stops polling with an explanation', () => {
    const tickStart = deploySrc.indexOf('const tick = async ()');
    assert.ok(tickStart >= 0, 'tick not found');
    const tick = deploySrc.slice(tickStart, deploySrc.indexOf('timer.current = setInterval', tickStart));
    // S25-L6 shape: r.ok gates the parse (non-OK -> null job), and
    // polling stops with an explanation after 3 failed ticks in a row
    // (one transient failure must not kill polling permanently).
    assert.ok(
      tick.includes('const j = r.ok ? asDeployJob(await parseJsonSafe(r)) : null;'),
      'tick must check r.ok before parsing the job',
    );
    assert.ok(tick.includes('if (failures >= 3)'), 'tick must give up after 3 consecutive failures');
    assert.ok(tick.includes('clearInterval'), 'tick must clear the interval on a non-OK status');
    assert.ok(tick.includes('Deploy status was lost'), 'tick must explain the lost status');
  });
  await check('L-R2-4: the post-start fetch in deploy() checks r.ok too', () => {
    const deployStart = deploySrc.indexOf('const deploy = async ()');
    assert.ok(deployStart >= 0, 'deploy() not found');
    const deployFn = deploySrc.slice(deployStart, deploySrc.indexOf('const stageLabel', deployStart));
    assert.ok(
      deployFn.includes('const j = r.ok ? asDeployJob(await parseJsonSafe(r)) : null;'),
      'post-start fetch must check r.ok before parsing the job',
    );
  });
}

// ---------------------------------------------------------------------------
// L-R2-5 — repo-create 403/404 message is neutral about the token kind.
// ---------------------------------------------------------------------------
function fakeOctokit(impl: {
  get?: (args: unknown) => Promise<unknown>;
  create?: (args: unknown) => Promise<unknown>;
  getUser?: () => Promise<unknown>;
}): Octokit {
  return {
    rest: {
      repos: {
        get: impl.get ?? (() => Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }))),
        createForAuthenticatedUser: impl.create ?? (() => Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }))),
      },
      users: {
        getAuthenticated: impl.getUser ?? (() => Promise.resolve({ data: { login: 'alice' } })),
      },
    },
  } as unknown as Octokit;
}

await check('L-R2-5: a 403 on repo create no longer blames GitHub App installation tokens', async () => {
  const octokit = fakeOctokit({
    create: () => Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 })),
  });
  await assert.rejects(
    () => ensureRepo(octokit, 'alice', 'shop', false),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(/cannot create repos here/.test(msg), `message was: ${msg}`);
      assert.ok(!/GitHub App installation tokens/.test(msg), `message still assumes an installation token: ${msg}`);
      assert.ok(/repo scope/.test(msg), `message must point at repo scope: ${msg}`);
      return true;
    },
  );
});

await check('L-R2-5: a 404 on repo create gets the same neutral message', async () => {
  const octokit = fakeOctokit({
    create: () => Promise.reject(Object.assign(new Error('Not Found'), { status: 404 })),
  });
  await assert.rejects(
    () => ensureRepo(octokit, 'alice', 'shop', false),
    /HTTP 404.*cannot create repos here/,
  );
});

// ---------------------------------------------------------------------------
// L-R2-6 — apiCall retries 429 + 5xx (honouring Retry-After) and 403
// only when it is a rate limit. Exercised through ensureRepo, which is
// the observable caller of the module-private apiCall.
// ---------------------------------------------------------------------------
await check('L-R2-6: a transient 502 is retried and then succeeds', async () => {
  let calls = 0;
  const octokit = fakeOctokit({
    get: () => {
      calls += 1;
      if (calls <= 2) return Promise.reject(Object.assign(new Error('Bad Gateway'), { status: 502 }));
      return Promise.resolve({ data: { html_url: 'https://github.com/alice/shop', private: false } });
    },
  });
  const url = await ensureRepo(octokit, 'alice', 'shop', false);
  assert.equal(url, 'https://github.com/alice/shop');
  assert.equal(calls, 3, '502 must be retried (old code failed immediately)');
});

await check('L-R2-6: a plain 403 fails at once — no wasted retries', async () => {
  let calls = 0;
  const octokit = fakeOctokit({
    get: () => {
      calls += 1;
      return Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }));
    },
  });
  await assert.rejects(() => ensureRepo(octokit, 'alice', 'shop', false), /Forbidden/);
  assert.equal(calls, 1, 'a scope 403 must not be retried (old code retried it 3 times)');
});

await check('L-R2-6: a 403 that IS a rate limit (Retry-After + message) is retried', async () => {
  let calls = 0;
  const octokit = fakeOctokit({
    get: () => {
      calls += 1;
      if (calls <= 2) {
        return Promise.reject(Object.assign(new Error('API rate limit exceeded for user'), {
          status: 403,
          response: { headers: { 'retry-after': '0' } },
        }));
      }
      return Promise.resolve({ data: { html_url: 'https://github.com/alice/shop', private: false } });
    },
  });
  const url = await ensureRepo(octokit, 'alice', 'shop', false);
  assert.equal(url, 'https://github.com/alice/shop');
  assert.equal(calls, 3, 'a rate-limit 403 must be retried');
});

await check('L-R2-6: a 429 with Retry-After is retried', async () => {
  let calls = 0;
  const octokit = fakeOctokit({
    get: () => {
      calls += 1;
      if (calls === 1) {
        return Promise.reject(Object.assign(new Error('Too Many Requests'), {
          status: 429,
          response: { headers: { 'retry-after': '0' } },
        }));
      }
      return Promise.resolve({ data: { html_url: 'https://github.com/alice/shop', private: false } });
    },
  });
  const url = await ensureRepo(octokit, 'alice', 'shop', false);
  assert.equal(url, 'https://github.com/alice/shop');
  assert.equal(calls, 2);
});

// ---------------------------------------------------------------------------
// L-R2-7 — owner/repo/branch validation + distinct createRef 422.
// ---------------------------------------------------------------------------
await check('L-R2-7: repo-part and branch validators', () => {
  assert.equal(isValidRepoPart('alice-bob_1.2'), true);
  assert.equal(isValidRepoPart('alice bob'), false);
  assert.equal(isValidRepoPart('alice/bob'), false);
  assert.equal(isValidBranchName('main'), true);
  assert.equal(isValidBranchName('feature/x'), true);
  assert.equal(isValidBranchName('my branch'), false);
  assert.equal(isValidBranchName('..'), false);
  assert.equal(isValidBranchName('a//b'), false);
  assert.equal(isValidBranchName('/main'), false);
  assert.equal(isValidBranchName('main.'), false);
  assert.equal(isValidBranchName('x.lock'), false);
  assert.equal(isValidBranchName('a?b'), false);
});

await check('L-R2-7: startDeploy rejects a malformed owner as an error job', async () => {
  const job = await startDeploy({ sessionId: 'session_test', repo: 'alice bob/shop' });
  const stage = await waitForTerminal(job.id);
  assert.equal(stage, 'error');
  assert.ok(/Invalid repository owner/.test(getDeployJob(job.id)?.error || ''), getDeployJob(job.id)?.error);
});

await check('L-R2-7: startDeploy rejects a malformed branch as an error job', async () => {
  const job = await startDeploy({ sessionId: 'session_test', repo: 'shop', branch: 'my branch' });
  const stage = await waitForTerminal(job.id);
  assert.equal(stage, 'error');
  assert.ok(/Invalid branch name/.test(getDeployJob(job.id)?.error || ''), getDeployJob(job.id)?.error);
  const job2 = await startDeploy({ sessionId: 'session_test', repo: 'shop', branch: '..' });
  const stage2 = await waitForTerminal(job2.id);
  assert.equal(stage2, 'error');
  assert.ok(/Invalid branch name/.test(getDeployJob(job2.id)?.error || ''), getDeployJob(job2.id)?.error);
});

await check('L-R2-7: a createRef 422 reports branch creation, not non-fast-forward', async () => {
  behaviour.repoGet = 'exists';
  behaviour.ghLogin = 'alice';
  behaviour.refs.clear();
  behaviour.createRefStatus = 422;
  await assert.rejects(
    () => pushFilesToGitHub({
      pairingId: OWNER_PAIRING,
      owner: 'alice',
      repo: 'shop',
      branch: 'dev',
      message: 'test',
      files: [{ repoPath: 'index.html', content: '<h1>x</h1>' }],
    }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(/could not create the dev branch/.test(msg), `message was: ${msg}`);
      assert.ok(!/non-fast-forward/.test(msg), `createRef must not claim non-fast-forward: ${msg}`);
      return true;
    },
  );
  behaviour.createRefStatus = 201;
});

await check('L-R2-7: an updateRef 422 still reports non-fast-forward', async () => {
  behaviour.repoGet = 'exists';
  behaviour.ghLogin = 'alice';
  behaviour.refs.set('main', 'head-sha-1');
  behaviour.updateRefStatus = 422;
  await assert.rejects(
    () => pushFilesToGitHub({
      pairingId: OWNER_PAIRING,
      owner: 'alice',
      repo: 'shop',
      branch: 'main',
      message: 'test',
      files: [{ repoPath: 'index.html', content: '<h1>x</h1>' }],
    }),
    /non-fast-forward/,
  );
  behaviour.updateRefStatus = 200;
  behaviour.refs.clear();
});

// ---------------------------------------------------------------------------
// L-R2-8 — bare repo names match stored owner/repo records.
// ---------------------------------------------------------------------------
await check('L-R2-8: findDeployServiceRecordForRepo matches a bare name and a case variant', async () => {
  await storeDeployServiceRecord({
    serviceId: 'srv-bare',
    repo: 'zoe/widget',
    branch: 'main',
    pairingId: null,
    createdAtMs: 1700000000000,
    updatedAtMs: 1700000000000,
    schemaVersion: 1,
  });
  const bare = await findDeployServiceRecordForRepo('widget', null);
  assert.ok(bare, 'bare repo name must find the owner/repo record');
  assert.equal(bare.serviceId, 'srv-bare');
  const cased = await findDeployServiceRecordForRepo('ZOE/WIDGET', null);
  assert.ok(cased, 'a differently-cased owner/repo must find the record');
  assert.equal(cased.serviceId, 'srv-bare');
  const other = await findDeployServiceRecordForRepo('bob/widget', null);
  assert.equal(other, null, 'another owner\'s same-named repo must not match');
});

// ---------------------------------------------------------------------------
// L-R2-10 — the GITHUB_TOKEN env fallback is legacy-pairing only.
// (Runs before any legacy token is stored, so the env path is reached.)
// ---------------------------------------------------------------------------
const PAIRING_P = 'cc'.repeat(16);

await check('L-R2-10: a pairing with no stored token gets nothing from the env fallback', async () => {
  const token = await getGitHubToken(PAIRING_P);
  assert.equal(token, null, 'a pairing must not silently receive the owner\'s env token');
  const conn = await getGitHubConnection(PAIRING_P);
  assert.equal(conn.connected, false);
});

await check('L-R2-10: the legacy owner still gets the env token', async () => {
  const token = await getGitHubToken(OWNER_PAIRING);
  assert.ok(token, 'legacy owner must still fall back to GITHUB_TOKEN');
  assert.equal(token.source, 'env');
  assert.equal(token.token, 'ghp_test-env-token-r3');
});

// ---------------------------------------------------------------------------
// L-R2-9 — token scope is validated at connect time.
// ---------------------------------------------------------------------------
await check('L-R2-9: the env-token status path reports a token without repo scope as not connected', async () => {
  behaviour.ghScopes = 'read:user';
  behaviour.ghLogin = 'env-user';
  const conn = await getGitHubConnection(OWNER_PAIRING);
  assert.equal(conn.connected, false);
  if (conn.connected) throw new Error('expected not connected');
  assert.ok(/repo scope/.test(conn.error || ''), `error was: ${conn.error || ''}`);
  behaviour.ghScopes = 'repo';
  const connOk = await getGitHubConnection(OWNER_PAIRING);
  assert.equal(connOk.connected, true);
  if (!connOk.connected) throw new Error('expected connected');
  assert.equal(connOk.source, 'env');
  behaviour.ghScopes = null;
});

const PAIRING_A = 'aa'.repeat(16);

await check('L-R2-9: storeGitHubToken rejects a token whose scopes provably lack repo', async () => {
  behaviour.ghScopes = 'read:user';
  behaviour.ghLogin = 'scope-user';
  await assert.rejects(
    () => storeGitHubToken('ghp_test-no-repo-scope', 'pat', PAIRING_A),
    /repo scope/,
  );
  behaviour.ghScopes = null;
});

await check('L-R2-9: storeGitHubToken accepts a token with repo scope, and one whose scopes are unknown', async () => {
  behaviour.ghScopes = 'repo, workflow';
  behaviour.ghLogin = 'scope-user';
  const meta = await storeGitHubToken('ghp_test-with-repo-scope', 'pat', PAIRING_A);
  assert.equal(meta.login, 'scope-user');
  // Fine-grained PATs expose no x-oauth-scopes header — accepted here
  // (unknown scope), failing loudly at push time if access is lacking.
  behaviour.ghScopes = null;
  const meta2 = await storeGitHubToken('ghp_test-unknown-scope', 'pat', PAIRING_A);
  assert.equal(meta2.login, 'scope-user');
});

// ---------------------------------------------------------------------------
// L-R2-11 — concurrent OAuth state persists lose no state.
// ---------------------------------------------------------------------------
await check('L-R2-11: twelve concurrent newOAuthState calls all survive on disk', async () => {
  // Pass1 A28-M5 caps 3 live states per pairing: distinct pairings.
  const states = await Promise.all(Array.from({ length: 12 }, (_, i) => newOAuthState((i + 1).toString(16).padStart(32, '0'))));
  assert.equal(new Set(states).size, 12, 'states must be unique');
  await new Promise((r) => setTimeout(r, 500)); // B28-M4 mint persist coalesces 250ms
  const raw = await fs.readFile(path.join(TMP_DIR, 'data', 'github-oauth-states.json'), 'utf-8');
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  for (const s of states) {
    assert.ok(s in parsed, `state ${s} missing from the persisted file (lost update / torn write)`);
  }
  for (const s of states) {
    const consumed = await consumeOAuthStateOwner(s);
    assert.equal(consumed.ok, true, `state ${s} must still be consumable`);
  }
});

// ---------------------------------------------------------------------------
// L-R2-12 — the OAuth callback URL refuses a remote Host with no env vars.
// ---------------------------------------------------------------------------
await check('L-R2-12: a remote Host with no APP_URL / RENDER_EXTERNAL_URL is refused', () => {
  setEnv('APP_URL', undefined);
  setEnv('RENDER_EXTERNAL_URL', undefined);
  assert.throws(() => getOAuthCallbackUrl('', 'evil.example.com'), /APP_URL/);
  assert.throws(() => getOAuthCallbackUrl('', 'site.onrender.com'), /APP_URL/);
});

await check('L-R2-12: localhost still works, and env vars still win', () => {
  setEnv('APP_URL', undefined);
  setEnv('RENDER_EXTERNAL_URL', undefined);
  assert.equal(getOAuthCallbackUrl('', 'localhost:3000'), 'http://localhost:3000/api/github/oauth/callback');
  assert.equal(getOAuthCallbackUrl('', ''), '/api/github/oauth/callback');
  setEnv('APP_URL', 'https://app.example.com/');
  assert.equal(getOAuthCallbackUrl('', 'evil.example.com'), 'https://app.example.com/api/github/oauth/callback');
  setEnv('APP_URL', undefined);
});

// ---------------------------------------------------------------------------
// L-R2-13 — pollRenderDeploy ends early on persistent non-OK responses.
// ---------------------------------------------------------------------------
await check('L-R2-13: a persistent 404 ends the poll as failed, not a 5-minute timeout', async () => {
  behaviour.poll = '404';
  const started = Date.now();
  const result = await pollRenderDeploy('srv-x', 'dep-gone', 'k', 5);
  const elapsed = Date.now() - started;
  assert.equal(result.outcome, 'failed');
  assert.ok(/no longer exists/.test(result.detail || ''), `detail was: ${result.detail || ''}`);
  assert.ok(elapsed < 5000, `must end early, took ${String(elapsed)}ms`);
  behaviour.poll = 'live';
});

await check('L-R2-13: persistent 500s end the poll as failed', async () => {
  behaviour.poll = '500';
  const result = await pollRenderDeploy('srv-x', 'dep-500', 'k', 5);
  assert.equal(result.outcome, 'failed');
  assert.ok(/HTTP 500/.test(result.detail || ''), `detail was: ${result.detail || ''}`);
  behaviour.poll = 'live';
});

await check('L-R2-13: a live deploy still reports live, and build_failed still reports failed', async () => {
  behaviour.poll = 'live';
  const live = await pollRenderDeploy('srv-x', 'dep-live', 'k', 5);
  assert.equal(live.outcome, 'live');
  behaviour.poll = 'build_failed';
  const failed = await pollRenderDeploy('srv-x', 'dep-bad', 'k', 5);
  assert.equal(failed.outcome, 'failed');
  assert.ok(/build_failed/.test(failed.detail || ''), `detail was: ${failed.detail || ''}`);
  behaviour.poll = 'live';
});

setDeployServicesCloudHandleForTests(null);
setCloudHandleForTests(null);

if (failures.length > 0) {
  console.error(`\ntest-r3-deploy-chain: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
}
console.log(`test-r3-deploy-chain: ${String(checks)}/${String(checks)} checks passed`);
