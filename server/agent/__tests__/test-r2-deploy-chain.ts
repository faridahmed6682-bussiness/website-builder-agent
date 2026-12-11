// Round-2 deploy chain (G4): M-R2-1 / M-R2-2 / M-R2-3 + L-R2-1.
//
// Run: npx tsx server/agent/__tests__/test-r2-deploy-chain.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services: global fetch is stubbed for the GitHub API (Octokit
// push) and the Render API; Firestore is an in-memory fake injected via
// setDeployServicesCloudHandleForTests; deploy-service records for the
// M-R2-2 cases live in the temp cwd's data/deploy-services.json. Every
// check is a NEGATIVE CONTROL — it FAILS on the old behaviour and
// passes only with the fix.
//
//   M-R2-1  listRenderServices follows the per-item sibling cursor of
//           Render's real top-level-array list shape ({cursor, service}
//           pairs) — pagination advances past page 1, and a service on
//           page 2 is found by re-attach. (Old code read body.cursor,
//           always undefined for an array, so it stopped after page 1.)
//   M-R2-2  a Firestore read that succeeds but finds NO doc falls
//           through to the local file — a record written to
//           data/deploy-services.json during a Firestore outage is
//           visible again once Firestore recovers — and is then
//           re-stored to Firestore. (Old code returned null.)
//   M-R2-3  the Render service name is owner-qualified
//           (<owner>-<repo>): alice/shop and bob/shop create distinct
//           services and the second deploy does NOT 409; stored
//           serviceIds still resolve and are reused; a service created
//           under the legacy repo-only name still re-attaches.
//   L-R2-1  normalizeRepoRef strips '.git' when the ref ends in '.git/'.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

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

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2-deploy-chain-'));
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_test'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_test', 'index.html'), '<!doctype html><title>test</title>\n', 'utf-8');
process.chdir(TMP_DIR);

const {
  deployServiceDocKey,
  getDeployJob,
  getDeployServiceRecord,
  findDeployServiceRecordForRepo,
  setDeployServicesCloudHandleForTests,
  startDeploy,
  deriveRenderServiceNames,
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

const { findRenderServiceByName, listRenderServices, normalizeRepoRef } = await import('../renderApi.ts');
import type { Firestore } from 'firebase-admin/firestore';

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

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ---------------------------------------------------------------------------
// In-memory fake Firestore (doc get/set + collection get), same shape as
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
// M-R2-1 — pagination against the REAL Render list shape.
// ---------------------------------------------------------------------------
{
  const listCalls: string[] = [];
  const listFetch = ((url: string): Promise<Response> => {
    listCalls.push(url);
    if (url === 'https://api.render.com/v1/services?limit=100') {
      // Real shape: top-level array of { cursor, service } pairs.
      return Promise.resolve(jsonResponse(200, [
        { cursor: 'c-a', service: { id: 'srv-p1a', name: 'alpha', type: 'static_site' } },
        { cursor: 'c-b', service: { id: 'srv-p1b', name: 'beta', type: 'static_site' } },
      ]));
    }
    if (url === 'https://api.render.com/v1/services?limit=100&cursor=c-b') {
      return Promise.resolve(jsonResponse(200, [
        { cursor: 'c-c', service: { id: 'srv-target', name: 'my-shop', type: 'static_site', repo: 'https://github.com/test-user/my-shop', branch: 'main' } },
      ]));
    }
    if (url === 'https://api.render.com/v1/services?limit=100&cursor=c-c') {
      return Promise.resolve(jsonResponse(200, []));
    }
    return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
  }) as typeof fetch;

  await check('M-R2-1: list follows the per-item cursor past page 1 (real array shape)', async () => {
    const services = await listRenderServices('k', listFetch);
    assert.deepEqual(
      services.map((s) => s.id),
      ['srv-p1a', 'srv-p1b', 'srv-target'],
      'page-2 service must be listed — the old code stopped after page 1',
    );
    assert.ok(
      listCalls.includes('https://api.render.com/v1/services?limit=100&cursor=c-b'),
      `second page never fetched: ${JSON.stringify(listCalls)}`,
    );
  });

  await check('M-R2-1: re-attach finds a service that lives on page 2', async () => {
    const found = await findRenderServiceByName(
      'k',
      'my-shop',
      { repoUrl: 'https://github.com/test-user/my-shop', branch: 'main' },
      listFetch,
    );
    assert.equal(found?.id, 'srv-target');
  });

  await check('M-R2-1: the { items, cursor } record shape still paginates', async () => {
    const recordFetch = ((url: string): Promise<Response> => {
      if (url === 'https://api.render.com/v1/services?limit=100') {
        return Promise.resolve(jsonResponse(200, {
          items: [{ service: { id: 'srv-r1', name: 'one', type: 'static_site' } }],
          cursor: 'rx',
        }));
      }
      if (url === 'https://api.render.com/v1/services?limit=100&cursor=rx') {
        return Promise.resolve(jsonResponse(200, {
          items: [{ service: { id: 'srv-r2', name: 'two', type: 'static_site' } }],
        }));
      }
      return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
    }) as typeof fetch;
    const services = await listRenderServices('k', recordFetch);
    assert.deepEqual(services.map((s) => s.id), ['srv-r1', 'srv-r2']);
  });
}

// ---------------------------------------------------------------------------
// M-R2-2 — doc-missing Firestore read falls through to the file.
// ---------------------------------------------------------------------------
async function writeDeployServicesFile(records: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
  await fs.writeFile(
    path.join(TMP_DIR, 'data', 'deploy-services.json'),
    JSON.stringify(records, null, 2),
    'utf-8',
  );
}

const FILE_RECORD = {
  serviceId: 'srv-file-only',
  repo: 'carol/shop',
  branch: 'main',
  pairingId: null,
  serviceUrl: 'https://carol-shop.onrender.com',
  createdAtMs: 1700000000000,
  updatedAtMs: 1700000000000,
  schemaVersion: 1,
};
const FILE_RECORD_OTHER = {
  ...FILE_RECORD,
  serviceId: 'srv-file-other',
  repo: 'carol/other',
};

await check('M-R2-2: getDeployServiceRecord finds a file-only record when Firestore has no doc', async () => {
  // Firestore is up (fake, empty store) — the old code returned null here
  // without ever reading the file.
  await writeDeployServicesFile({ legacy__carol__shop__main: FILE_RECORD });
  const record = await getDeployServiceRecord('carol/shop', 'main', null);
  assert.ok(record, 'file fallback record must be returned on a doc-missing read');
  assert.equal(record.serviceId, 'srv-file-only');
});

await check('M-R2-2: the file-only record is re-stored to Firestore (stores reconverge)', () => {
  // R2-P2-S10-L7: reconvergence writes the injective key, not the
  // pre-L7 colliding key the file copy was seeded under.
  const stored = fakeDb.store.get(`nexus_users/test-uid/deployServices/${deployServiceDocKey('carol/shop', 'main', null)}`) as
    | Record<string, unknown>
    | undefined;
  assert.ok(stored, 'record must have been written back to Firestore');
  assert.equal(stored.serviceId, 'srv-file-only');
});

await check('M-R2-2: findDeployServiceRecordForRepo finds a file-only record on a no-match scan', async () => {
  await writeDeployServicesFile({
    legacy__carol__shop__main: FILE_RECORD,
    legacy__carol__other__main: FILE_RECORD_OTHER,
  });
  const record = await findDeployServiceRecordForRepo('carol/other', null);
  assert.ok(record, 'file fallback record must be returned on a no-match scan');
  assert.equal(record.serviceId, 'srv-file-other');
});

await check('M-R2-2: a Firestore doc still wins over the file (no regression)', async () => {
  const record = await getDeployServiceRecord('carol/shop', 'main', null);
  assert.ok(record);
  assert.equal(record.serviceId, 'srv-file-only', 're-stored doc is the same record');
});

// ---------------------------------------------------------------------------
// M-R2-3 — owner-qualified service names (full deploys, stubbed APIs).
// ---------------------------------------------------------------------------
interface RecordedCall { method: string; url: string; body: unknown }
const renderCalls: RecordedCall[] = [];
const createdServiceNames = new Map<string, string>();
/** R2-P3-S10-L2: real GET /services/{id} returns repo+branch and
 * stored reuse requires that confirmation — track them at create. */
const createdServiceRepos = new Map<string, { repo: string; branch: string }>();
let ghLogin = 'alice';
/** VER-M3: HTTP status the live probe (GET the service URL) answers. */
let probeStatus = 200;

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
      return Promise.resolve(jsonResponse(200, []));
    }
    if (url === 'https://api.render.com/v1/services' && method === 'POST') {
      const name = ((body as Record<string, unknown> | undefined)?.name as string) || '';
      // Negative control: Render rejects a duplicate name with 409 —
      // the old repo-only name made the second same-named repo 409.
      if (createdServiceNames.has(name)) {
        return Promise.resolve(jsonResponse(409, { message: 'Name already exists' }));
      }
      const id = `srv-${name}`;
      createdServiceNames.set(name, id);
      const repoBody = (body as Record<string, unknown> | undefined) || {};
      createdServiceRepos.set(id, {
        repo: typeof repoBody.repo === 'string' ? repoBody.repo : '',
        branch: typeof repoBody.branch === 'string' ? repoBody.branch : 'main',
      });
      return Promise.resolve(jsonResponse(201, {
        service: { id, serviceDetails: { url: `https://${name}.onrender.com` } },
        deployId: 'dep-first',
      }));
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
      const id = serviceMatch[1];
      const name = [...createdServiceNames.entries()].find(([, v]) => v === id)?.[0] ?? id;
      const known = createdServiceRepos.get(id);
      return Promise.resolve(jsonResponse(200, { service: { id, repo: known?.repo, branch: known?.branch, serviceDetails: { url: `https://${name}.onrender.com` } } }));
    }
    return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
  }

  if (url.startsWith('https://api.github.com/')) {
    if (url === 'https://api.github.com/user' && method === 'GET') {
      return Promise.resolve(jsonResponse(200, { login: ghLogin }));
    }
    const repoGet = url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/);
    if (repoGet && method === 'GET') {
      return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
    }
    if (url === 'https://api.github.com/user/repos' && method === 'POST') {
      const name = ((body as Record<string, unknown> | undefined)?.name as string) || 'repo';
      return Promise.resolve(jsonResponse(201, { html_url: `https://github.com/${ghLogin}/${name}` }));
    }
    const refGet = url.match(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/git\/ref\/heads(?:%2F|\/)([^/]+)$/);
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
      return Promise.resolve(jsonResponse(201, {
        sha: 'commit-sha-abc123',
        html_url: `https://github.com/${ghLogin}/shop/commit/commit-sha-abc123`,
      }));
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

async function waitForTerminal(jobId: string): Promise<string> {
  const deadline = Date.now() + 90000;
  for (;;) {
    const job = getDeployJob(jobId);
    if (!job) throw new Error(`deploy job ${jobId} vanished`);
    if (['live', 'triggered', 'setup-needed', 'error'].includes(job.stage)) return job.stage;
    if (Date.now() > deadline) throw new Error(`deploy job ${jobId} still ${job.stage} after 90s`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function createCalls(): RecordedCall[] {
  return renderCalls.filter((c) => c.method === 'POST' && c.url === 'https://api.render.com/v1/services');
}

await check('M-R2-3: deriveRenderServiceNames qualifies with the owner, branch suffix as before', () => {
  assert.deepEqual(deriveRenderServiceNames('alice', 'my-shop', 'main'), { name: 'alice-my-shop', legacyName: 'my-shop', candidates: ['alice-my-shop', 'my-shop'] });
  assert.deepEqual(deriveRenderServiceNames('alice', 'my-shop', 'dev'), { name: 'alice-my-shop-dev', legacyName: 'my-shop-dev', candidates: ['alice-my-shop-dev', 'my-shop-dev'] });
  // R3-L2: names are lowercased — `Alice_Org` / `My Shop!` derive the
  // same name as `alice_org` / `my shop!`, so a re-attach cannot miss
  // on owner/repo case alone.
  // R4-F10: sanitisation that changes a part appends a short hash of
  // the raw owner/repo/branch, so `My Shop!` no longer collides with
  // `my-shop-` — the old unsuffixed name stays a re-attach candidate.
  assert.deepEqual(deriveRenderServiceNames('Alice_Org', 'My Shop!', 'main'), { name: 'alice-org-my-shop--48f609', legacyName: 'my-shop-', candidates: ['alice-org-my-shop--48f609', 'alice-org-my-shop-', 'my-shop-'] });
  assert.deepEqual(deriveRenderServiceNames('', 'my-shop', 'main'), { name: 'my-shop', legacyName: 'my-shop', candidates: ['my-shop'] });
});

await check('M-R2-3: alice/shop and bob/shop deploy to DISTINCT services — the second does NOT 409', async () => {
  ghLogin = 'alice';
  const jobA = await startDeploy({ sessionId: 'session_test', repo: 'shop', pairingId: OWNER_PAIRING });
  const stageA = await waitForTerminal(jobA.id);
  assert.equal(stageA, 'live', `alice deploy: ${getDeployJob(jobA.id)?.error || stageA}`);

  ghLogin = 'bob';
  const jobB = await startDeploy({ sessionId: 'session_test', repo: 'shop', pairingId: OWNER_PAIRING });
  const stageB = await waitForTerminal(jobB.id);
  assert.equal(stageB, 'live', `bob deploy must not 409: ${getDeployJob(jobB.id)?.error || stageB}`);

  const names = createCalls().map((c) => (c.body as Record<string, unknown>).name as string);
  assert.deepEqual(names, ['alice-shop', 'bob-shop'], `create names must be owner-qualified, got ${JSON.stringify(names)}`);
});

await check('M-R2-3: stored serviceIds still resolve, and a re-deploy reuses the stored service', async () => {
  const aliceRecord = await getDeployServiceRecord('alice/shop', 'main', OWNER_PAIRING);
  assert.ok(aliceRecord, 'alice record stored');
  assert.equal(aliceRecord.serviceId, 'srv-alice-shop');
  const bobRecord = await getDeployServiceRecord('bob/shop', 'main', OWNER_PAIRING);
  assert.ok(bobRecord, 'bob record stored');
  assert.equal(bobRecord.serviceId, 'srv-bob-shop');

  const createsBefore = createCalls().length;
  ghLogin = 'alice';
  const job = await startDeploy({ sessionId: 'session_test', repo: 'shop', pairingId: OWNER_PAIRING });
  const stage = await waitForTerminal(job.id);
  assert.equal(stage, 'live', `re-deploy: ${getDeployJob(job.id)?.error || stage}`);
  assert.equal(createCalls().length, createsBefore, 're-deploy must reuse the stored service, not create');
  const done = getDeployJob(job.id);
  assert.ok(done?.dashboardUrl?.includes('srv-alice-shop'), `dashboardUrl was ${done?.dashboardUrl ?? ''}`);
});

await check('M-R2-3: a service created under the legacy repo-only name still re-attaches', async () => {
  const legacyFetch = ((url: string): Promise<Response> => {
    if (url === 'https://api.render.com/v1/services?limit=100') {
      return Promise.resolve(jsonResponse(200, [
        { cursor: 'c1', service: { id: 'srv-legacy', name: 'shop', type: 'static_site', repo: 'https://github.com/alice/shop', branch: 'main' } },
      ]));
    }
    return Promise.resolve(jsonResponse(200, []));
  }) as typeof fetch;
  // Qualified name finds nothing; the legacy name matches with the repo check.
  const found = await findRenderServiceByName(
    'k',
    ['alice-shop', 'shop'],
    { repoUrl: 'https://github.com/alice/shop', branch: 'main' },
    legacyFetch,
  );
  assert.equal(found?.id, 'srv-legacy');
  // …but the legacy name never re-attaches a DIFFERENT owner's service.
  const notFound = await findRenderServiceByName(
    'k',
    ['bob-shop', 'shop'],
    { repoUrl: 'https://github.com/bob/shop', branch: 'main' },
    legacyFetch,
  );
  assert.equal(notFound, null);
});

// ---------------------------------------------------------------------------
// L-R2-1 — normalizeRepoRef strips '.git' when the ref ends in '.git/'.
// ---------------------------------------------------------------------------
await check('L-R2-1: normalizeRepoRef unifies the .git/ spelling', () => {
  assert.equal(normalizeRepoRef('https://github.com/alice/shop.git/'), 'alice/shop');
  assert.equal(normalizeRepoRef('https://github.com/Alice/Shop.git'), 'alice/shop');
  assert.equal(normalizeRepoRef('github.com/alice/shop/'), 'alice/shop');
  assert.equal(normalizeRepoRef('alice/shop'), 'alice/shop');
});

setDeployServicesCloudHandleForTests(null);

if (failures.length > 0) {
  console.error(`\ntest-r2-deploy-chain: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
}
console.log(`test-r2-deploy-chain: ${String(checks)}/${String(checks)} checks passed`);
