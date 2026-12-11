// Round-2 Pass-3 slice 10 fixes (2026-12-11) — deploy cluster.
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s10-deploy-fixes.ts
//
//   M1  adopting another deploy's in-flight deploy must still publish
//       this job's own commit afterwards (trigger + poll own deploy).
//   L1  re-attach with an unreadable latest deploy must not trigger;
//       an incomplete (pagination-capped) service list must not read
//       as "service absent".
//   L2  stored-service reuse requires repo+branch confirmation.
//   L3  restore/prune/record lookup are not defeated by the 200 bound.
//   L4  old-key Firestore docs are cleaned on store; the newer record
//       wins across stores.
//   L5  partialFailure is surfaced by every production caller.
//   L6  corrupt durable records are rejected by the validators.
//   L7  invalid deploys fail before queueing for a concurrency slot.
//   L8  a queued/pre-trigger job restarts retryable, not `triggered`.
//   L9  deployStatus counts the env hook only for owner pairings.
//   L10 dashboardUrl encodes the stored serviceId.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.GITHUB_TOKEN = 'ghp_test-fake-github-token';
process.env.SERVER_AUTH_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.RENDER_DEPLOY_HOOK_URL = '';
process.env.RENDER_SERVICE_URL = '';
process.env.RENDER_SERVICE_ID = '';
process.env.RENDER_OWNER_ID = '';

const ORIGINAL_CWD = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2p3-s10-'));
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_test'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_test', 'index.html'), '<!doctype html><title>test</title>\n', 'utf-8');
process.chdir(TMP_DIR);

const deploy = await import('../deployService.ts');
const render = await import('../renderApi.ts');
const OWNER_PAIRING = 'e5'.repeat(16);
const FOREIGN_PAIRING = 'f6'.repeat(16);
const { registerPairing, setPairingRegistryFileForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');
setPairingRegistryFileForTests(path.join(TMP_DIR, 'pairings-r2p3-s10-test.json'));
setPairingRegistryMirrorForTests(null);
registerPairing(OWNER_PAIRING); // first registration claims ownership
registerPairing(FOREIGN_PAIRING);
import type { Firestore } from 'firebase-admin/firestore';
import type { DeployJob } from '../deployService.ts';

// Speed up the production 10 s poll when the hook exists (post-fix).
(deploy as unknown as { setDeployPollIntervalForTests?: (ms: number | null) => void })
  .setDeployPollIntervalForTests?.(1);

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`FAIL - ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Fake Firestore with query support (where/orderBy/limit/startAfter),
// so the 200-doc bound behaviour is exercised for real.
type DocData = Record<string, unknown>;
class FakeQuery {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly collPath: string,
    private readonly filters: Array<{ field: string; op: string; value: unknown }> = [],
    private readonly order: { field: string; dir: string } | null = null,
    private readonly limitN: number | null = null,
    private readonly afterPath: string | null = null,
  ) {}
  where(field: string, op: string, value: unknown): FakeQuery {
    return new FakeQuery(this.store, this.collPath, [...this.filters, { field, op, value }], this.order, this.limitN, this.afterPath);
  }
  orderBy(field: string, dir = 'asc'): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.filters, { field, dir }, this.limitN, this.afterPath);
  }
  limit(n: number): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.filters, this.order, n, this.afterPath);
  }
  startAfter(doc: { ref: { path: string } }): FakeQuery {
    return new FakeQuery(this.store, this.collPath, this.filters, this.order, this.limitN, doc.ref.path);
  }
  get(): Promise<{ docs: Array<{ data: () => unknown; ref: { path: string; delete: () => Promise<void> } }> }> {
    const prefix = `${this.collPath}/`;
    let entries = [...this.store.entries()]
      .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
      .map(([k, v]) => ({ path: k, data: v as DocData }));
    for (const f of this.filters) {
      entries = entries.filter(({ data }) => {
        const v = data[f.field];
        if (f.op === '==') return v === f.value;
        if (f.op === '<') return typeof v === 'string' && typeof f.value === 'string' && v < f.value;
        if (f.op === 'in') return Array.isArray(f.value) && f.value.includes(v);
        return false;
      });
    }
    if (this.order) {
      const { field, dir } = this.order;
      entries.sort((a, b) => {
        const av = a.data[field] as string | number;
        const bv = b.data[field] as string | number;
        const cmp = av < bv ? -1 : av > bv ? 1 : a.path < b.path ? -1 : 1;
        return dir === 'desc' ? -cmp : cmp;
      });
    } else {
      entries.sort((a, b) => (a.path < b.path ? -1 : 1));
    }
    if (this.afterPath) {
      const idx = entries.findIndex((e) => e.path === this.afterPath);
      entries = idx >= 0 ? entries.slice(idx + 1) : entries;
    }
    if (this.limitN !== null) entries = entries.slice(0, this.limitN);
    return Promise.resolve({
      docs: entries.map((e) => ({
        data: () => e.data,
        ref: { path: e.path, delete: () => { this.store.delete(e.path); return Promise.resolve(); } },
      })),
    });
  }
}
class FakeRef {
  constructor(private readonly store: Map<string, unknown>, readonly path: string) {}
  collection(name: string): FakeRef { return new FakeRef(this.store, `${this.path}/${name}`); }
  doc(id: string): FakeRef { return new FakeRef(this.store, `${this.path}/${id}`); }
  where(field: string, op: string, value: unknown): FakeQuery {
    return new FakeQuery(this.store, this.path).where(field, op, value);
  }
  orderBy(field: string, dir = 'asc'): FakeQuery {
    return new FakeQuery(this.store, this.path).orderBy(field, dir);
  }
  limit(n: number): FakeQuery { return new FakeQuery(this.store, this.path).limit(n); }
  get(): Promise<{ exists: boolean; data: () => unknown; docs: Array<{ data: () => unknown; ref: { path: string; delete: () => Promise<void> } }> }> {
    const data = this.store.get(this.path);
    return new FakeQuery(this.store, this.path).get()
      .then((snap) => ({ exists: data !== undefined, data: () => data, docs: snap.docs }));
  }
  set(data: Record<string, unknown>): Promise<void> {
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) throw new Error(`Firestore set() rejected undefined field "${k}"`);
    }
    this.store.set(this.path, { ...data });
    return Promise.resolve();
  }
  delete(): Promise<void> { this.store.delete(this.path); return Promise.resolve(); }
}
class FakeFirestore {
  readonly store = new Map<string, unknown>();
  collection(name: string): FakeRef { return new FakeRef(this.store, name); }
}
let fakeDb = new FakeFirestore();
function resetStores(): void {
  fakeDb = new FakeFirestore();
  deploy.setDeployServicesCloudHandleForTests({ db: fakeDb as unknown as Firestore, uid: 'test-uid' });
  deploy.clearDeployJobsForTests();
}
resetStores();

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// Configurable fetch stub: GitHub push + Render API + live probe.
let hangPush = false;
let hangResolvers: Array<() => void> = [];
let hookCalls = 0;
let triggerCalls: Array<{ serviceId: string; body: string }> = [];
let renderHandler: ((url: string, method: string, init?: RequestInit) => Response | null) | null = null;
const HOOK_URL = 'https://api.render.com/deploy/srv-hook?key=test';
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  if (url === HOOK_URL && method === 'POST') {
    hookCalls += 1;
    return Promise.resolve(jsonResponse(200, {}));
  }
  if (url.startsWith('https://api.github.com/')) {
    if (url === 'https://api.github.com/user' && method === 'GET') {
      if (hangPush) {
        return new Promise<Response>((resolve) => {
          hangResolvers.push(() => resolve(jsonResponse(200, { login: 'test-user' })));
        });
      }
      return Promise.resolve(jsonResponse(200, { login: 'test-user' }));
    }
    if (/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+$/.test(url) && method === 'GET') {
      return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
    }
    if (url === 'https://api.github.com/user/repos' && method === 'POST') {
      const name = ((JSON.parse(String(init?.body || '{}')) as Record<string, unknown>).name as string) || 'repo';
      return Promise.resolve(jsonResponse(201, { html_url: `https://github.com/test-user/${name}` }));
    }
    if (/\/git\/ref\/heads\//.test(url) && method === 'GET') return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
    if (/\/git\/blobs$/.test(url)) return Promise.resolve(jsonResponse(201, { sha: 'blob-x' }));
    if (/\/git\/trees$/.test(url)) return Promise.resolve(jsonResponse(201, { sha: 'tree-x' }));
    if (/\/git\/commits$/.test(url)) return Promise.resolve(jsonResponse(201, { sha: 'sha-x', html_url: 'https://github.com/test-user/x/commit/sha-x' }));
    if (/\/git\/refs$/.test(url)) return Promise.resolve(jsonResponse(201, {}));
    return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
  }
  if (url.startsWith('https://api.render.com/v1/')) {
    const trigger = url.match(/^https:\/\/api\.render\.com\/v1\/services\/([^/]+)\/deploys$/);
    if (trigger && method === 'POST') {
      triggerCalls.push({ serviceId: trigger[1], body: String(init?.body || '') });
    }
    const handled = renderHandler?.(url, method, init);
    if (handled) return Promise.resolve(handled);
    return Promise.resolve(jsonResponse(404, { message: 'render not stubbed' }));
  }
  if (url.endsWith('.onrender.com') || url.endsWith('.onrender.com/')) {
    return Promise.resolve(new Response('<html>ok</html>', { status: 200 }));
  }
  return Promise.resolve(jsonResponse(404, { message: 'unexpected URL in test stub' }));
}) as typeof fetch;

async function waitStage(jobId: string, stages: string[]): Promise<DeployJob> {
  const deadline = Date.now() + 45_000;
  for (;;) {
    const job = deploy.getDeployJob(jobId);
    if (job && stages.includes(job.stage)) return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} stuck at ${job?.stage ?? 'missing'} (${job?.message ?? ''} ${job?.error ?? ''})`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function seedJob(job: Partial<DeployJob> & { id: string }): DeployJob {
  const now = new Date().toISOString();
  return { stage: 'live', message: 'seeded', pairingId: null, createdAt: now, updatedAt: now, ...job } as DeployJob;
}

async function resetFiles(): Promise<void> {
  await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
  await fs.writeFile(path.join(TMP_DIR, 'data', 'deploy-services.json'), '{}', 'utf-8');
  await fs.writeFile(path.join(TMP_DIR, 'data', 'deploy-jobs.json'), '{}', 'utf-8');
}

try {
  await check('M1: adopted in-flight deploy going live still triggers+polls this job\'s own commit', async () => {
    resetStores(); await resetFiles();
    triggerCalls = [];
    process.env.RENDER_API_KEY = 'rk-test';
    renderHandler = (url, method) => {
      if (url === 'https://api.render.com/v1/services?limit=100') {
        return jsonResponse(200, [{ service: { id: 'srv-adopt', name: 'test-user-adopt-shop', type: 'static_site', repo: 'https://github.com/test-user/adopt-shop', branch: 'main', serviceDetails: { url: 'https://adopt-shop.onrender.com' } } }]);
      }
      if (url === 'https://api.render.com/v1/services/srv-adopt/deploys?limit=1') {
        return jsonResponse(200, [{ deploy: { id: 'dep-winner', status: 'build_in_progress' }, cursor: 'c' }]);
      }
      if (url === 'https://api.render.com/v1/services/srv-adopt/deploys/dep-winner') return jsonResponse(200, { deploy: { status: 'live' } });
      if (url === 'https://api.render.com/v1/services/srv-adopt/deploys' && method === 'POST') return jsonResponse(201, { deploy: { id: 'dep-own' } });
      if (url === 'https://api.render.com/v1/services/srv-adopt/deploys/dep-own') return jsonResponse(200, { deploy: { status: 'live' } });
      return null;
    };
    try {
      const job = await deploy.startDeploy({ sessionId: 'session_test', repo: 'test-user/adopt-shop', pairingId: OWNER_PAIRING });
      const done = await waitStage(job.id, ['live', 'error', 'triggered', 'setup-needed']);
      assert.equal(done.stage, 'live', done.error || done.message);
      assert.equal(triggerCalls.length, 1, 'own commit must be triggered after the adopted deploy finishes');
      assert.match(triggerCalls[0].body, /sha-x/, 'trigger must carry this job\'s pushed commit');
    } finally { process.env.RENDER_API_KEY = ''; renderHandler = null; }
  });

  await check('L1: re-attach with unreadable latest deploy ends triggered without triggering', async () => {
    resetStores(); await resetFiles();
    triggerCalls = [];
    process.env.RENDER_API_KEY = 'rk-test';
    renderHandler = (url, method) => {
      if (url === 'https://api.render.com/v1/services?limit=100') {
        return jsonResponse(200, [{ service: { id: 'srv-unread', name: 'test-user-unread-shop', type: 'static_site', repo: 'https://github.com/test-user/unread-shop', branch: 'main', serviceDetails: { url: 'https://unread-shop.onrender.com' } } }]);
      }
      if (url === 'https://api.render.com/v1/services/srv-unread/deploys?limit=1') return jsonResponse(500, { message: 'boom' });
      if (url === 'https://api.render.com/v1/services/srv-unread/deploys' && method === 'POST') return jsonResponse(201, { deploy: { id: 'dep-second' } });
      if (url.includes('/deploys/dep-second')) return jsonResponse(200, { deploy: { status: 'live' } });
      return null;
    };
    try {
      const job = await deploy.startDeploy({ sessionId: 'session_test', repo: 'test-user/unread-shop', pairingId: OWNER_PAIRING });
      const done = await waitStage(job.id, ['live', 'error', 'triggered', 'setup-needed']);
      assert.equal(done.stage, 'triggered', done.error || done.message);
      assert.equal(triggerCalls.length, 0, 'must not supersede a possibly-running first deploy');
      assert.match(done.message, /deploy again/i);
    } finally { process.env.RENDER_API_KEY = ''; renderHandler = null; }
  });

  await check('L1: pagination-capped service list throws instead of reading as absent', async () => {
    let pages = 0;
    const endless = ((input: unknown) => {
      const url = input instanceof Request ? input.url : String(input);
      pages += 1;
      return Promise.resolve(jsonResponse(200, [
        { service: { id: `srv-${String(pages)}`, name: `svc-${String(pages)}`, type: 'static_site' }, cursor: `cursor-${String(pages)}` },
      ]));
      void url;
    }) as typeof fetch;
    await assert.rejects(() => render.listRenderServices('k', endless), /incomplete|too many/i);
  });

  await check('L2: stored service with unconfirmed repo/branch is not triggered blind', async () => {
    resetStores(); await resetFiles();
    triggerCalls = [];
    await deploy.storeDeployServiceRecord({
      serviceId: 'srv-stored', repo: 'test-user/unconf-shop', branch: 'main',
      pairingId: OWNER_PAIRING, createdAtMs: 1, updatedAtMs: 1, schemaVersion: 1,
    });
    process.env.RENDER_API_KEY = 'rk-test';
    renderHandler = (url, method) => {
      if (url === 'https://api.render.com/v1/services/srv-stored') {
        return jsonResponse(200, { service: { id: 'srv-stored', name: 'whatever' } });
      }
      if (url === 'https://api.render.com/v1/services?limit=100') return jsonResponse(200, []);
      if (url === 'https://api.render.com/v1/owners') return jsonResponse(200, [{ owner: { id: 'own-1', type: 'user' }, cursor: 'c' }]);
      if (url === 'https://api.render.com/v1/services' && method === 'POST') {
        return jsonResponse(201, { service: { id: 'srv-new', serviceDetails: { url: 'https://unconf-shop.onrender.com' } }, deployId: 'dep-new' });
      }
      if (url === 'https://api.render.com/v1/services/srv-new/deploys/dep-new') return jsonResponse(200, { deploy: { status: 'live' } });
      if (url.endsWith('/deploys') && method === 'POST') return jsonResponse(201, { deploy: { id: 'dep-blind' } });
      if (url.includes('/deploys/dep-blind')) return jsonResponse(200, { deploy: { status: 'live' } });
      return null;
    };
    try {
      const job = await deploy.startDeploy({ sessionId: 'session_test', repo: 'test-user/unconf-shop', pairingId: OWNER_PAIRING });
      const done = await waitStage(job.id, ['live', 'error', 'triggered', 'setup-needed']);
      assert.equal(triggerCalls.filter((t) => t.serviceId === 'srv-stored').length, 0, 'unverified stored service must never be triggered');
      assert.equal(done.stage, 'live', done.error || done.message);
      assert.match(done.dashboardUrl || '', /srv-new/);
    } finally { process.env.RENDER_API_KEY = ''; renderHandler = null; }
  });

  await check('L3: restore finds in-flight + prunes stale terminal past the newest 200; record lookup past 200', async () => {
    resetStores(); await resetFiles();
    const now = Date.now();
    for (let i = 0; i < 250; i++) {
      const j = seedJob({ id: `l3-term-${String(i)}`, stage: 'live', updatedAt: new Date(now - i * 1000).toISOString() });
      fakeDb.store.set(`nexus_users/test-uid/deployJobs/${j.id}`, { ...j });
    }
    const running = seedJob({
      id: 'l3-running', stage: 'deploying', repo: 'alice/l3', branch: 'main',
      updatedAt: new Date(now - 60 * 60 * 1000).toISOString(),
      ...({ renderTriggered: true } as Partial<DeployJob>),
    });
    fakeDb.store.set(`nexus_users/test-uid/deployJobs/${running.id}`, { ...running });
    const stale = seedJob({
      id: 'l3-stale', stage: 'live',
      updatedAt: new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString(),
    });
    fakeDb.store.set(`nexus_users/test-uid/deployJobs/${stale.id}`, { ...stale });
    await deploy.restoreDeployJobs();
    assert.equal(deploy.getDeployJob('l3-running')?.stage, 'triggered', 'in-flight job past the 200 bound must be restored');
    assert.ok(!fakeDb.store.has('nexus_users/test-uid/deployJobs/l3-stale'), 'stale terminal doc past the 200 bound must be pruned');
    // Service-record lookup past 200 newer records.
    for (let i = 0; i < 250; i++) {
      fakeDb.store.set(`nexus_users/test-uid/deployServices/other-${String(i)}`, {
        serviceId: `srv-other-${String(i)}`, repo: `alice/other-${String(i)}`, branch: 'main',
        pairingId: null, createdAtMs: i, updatedAtMs: 10_000 + i, schemaVersion: 1,
      });
    }
    fakeDb.store.set('nexus_users/test-uid/deployServices/target-old', {
      serviceId: 'srv-target', repo: 'alice/l3-target', branch: 'main',
      pairingId: null, createdAtMs: 1, updatedAtMs: 1, schemaVersion: 1,
    });
    const found = await deploy.findDeployServiceRecordForRepo('alice/l3-target', null);
    assert.equal(found?.serviceId, 'srv-target', 'older record past the 200 bound must be found');
  });

  await check('L4: newer file record beats stale old-key Firestore doc; store deletes old-key doc', async () => {
    resetStores(); await resetFiles();
    const key = deploy.deployServiceDocKey('alice/l4-shop', 'main', null);
    fakeDb.store.set('nexus_users/test-uid/deployServices/legacy__alice__l4-shop__main', {
      serviceId: 'srv-stale-a', repo: 'alice/l4-shop', branch: 'main',
      pairingId: null, createdAtMs: 1, updatedAtMs: 100, schemaVersion: 1,
    });
    await fs.writeFile(path.join(TMP_DIR, 'data', 'deploy-services.json'), JSON.stringify({
      [key]: { serviceId: 'srv-newer-b', repo: 'alice/l4-shop', branch: 'main', pairingId: null, createdAtMs: 1, updatedAtMs: 9999, schemaVersion: 1 },
    }), 'utf-8');
    const got = await deploy.getDeployServiceRecord('alice/l4-shop', 'main', null);
    assert.equal(got?.serviceId, 'srv-newer-b', 'the newer record must win across stores');
    // Store cleans the pre-L7 Firestore doc.
    resetStores(); await resetFiles();
    fakeDb.store.set('nexus_users/test-uid/deployServices/legacy__alice__l4-shop__main', {
      serviceId: 'srv-stale-a', repo: 'alice/l4-shop', branch: 'main',
      pairingId: null, createdAtMs: 1, updatedAtMs: 100, schemaVersion: 1,
    });
    await deploy.storeDeployServiceRecord({
      serviceId: 'srv-fresh', repo: 'alice/l4-shop', branch: 'main',
      pairingId: null, createdAtMs: 2, updatedAtMs: 200, schemaVersion: 1,
    });
    assert.ok(!fakeDb.store.has('nexus_users/test-uid/deployServices/legacy__alice__l4-shop__main'),
      'old-key Firestore doc must be deleted on store');
  });

  await check('L5: every apiOrchestrator caller surfaces partialFailure', async () => {
    const src = await fs.readFile(path.join(ORIGINAL_CWD, 'server/agent/apiOrchestrator.ts'), 'utf-8');
    const uses = src.match(/deployed\.partialFailure/g) || [];
    assert.ok(uses.length >= 3, `expected >=3 deployed.partialFailure uses, got ${String(uses.length)}`);
  });

  await check('L6: corrupt job/service records are rejected, not restored/returned', async () => {
    resetStores(); await resetFiles();
    const corrupt = {
      id: 'l6-corrupt', stage: 'triggered', message: 'x', pairingId: null,
      repo: 123, branch: 'main', guardKey: 456,
      guardHoldUntil: new Date(Date.now() + 600_000).toISOString(),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    fakeDb.store.set('nexus_users/test-uid/deployJobs/l6-corrupt', corrupt);
    await deploy.restoreDeployJobs();
    assert.equal(deploy.getDeployJob('l6-corrupt'), undefined, 'corrupt job must not be restored');
    const badServiceKey = deploy.deployServiceDocKey('alice/l6-shop', 'main', null);
    fakeDb.store.set(`nexus_users/test-uid/deployServices/${badServiceKey}`, {
      serviceId: 'srv-bad', repo: 'alice/l6-shop', branch: 'main', pairingId: null,
      serviceUrl: 123, createdAtMs: 1, updatedAtMs: 1, schemaVersion: 1,
    });
    assert.equal(await deploy.getDeployServiceRecord('alice/l6-shop', 'main', null), null,
      'record with non-string serviceUrl must be rejected');
  });

  await check('L8: queued/pre-trigger job restarts as retryable error; render-triggered restarts triggered', async () => {
    resetStores(); await resetFiles();
    const queued = seedJob({
      id: 'l8-queued', stage: 'building', message: 'Queued — waiting for a free deploy slot…',
      guardKey: 'legacy__alice/queued-shop__main', repo: 'alice/queued-shop', branch: 'main',
    });
    const triggeredJob = seedJob({
      id: 'l8-triggered', stage: 'deploying', repo: 'alice/trig-shop', branch: 'main',
      guardKey: 'legacy__alice/trig-shop__main',
      ...({ renderTriggered: true } as Partial<DeployJob>),
    });
    fakeDb.store.set(`nexus_users/test-uid/deployJobs/${queued.id}`, { ...queued });
    fakeDb.store.set(`nexus_users/test-uid/deployJobs/${triggeredJob.id}`, { ...triggeredJob });
    await deploy.restoreDeployJobs();
    const restoredQueued = deploy.getDeployJob('l8-queued');
    assert.equal(restoredQueued?.stage, 'error', 'never-started job must not claim to be running on Render');
    assert.match(restoredQueued?.message || '', /deploy again/i);
    assert.equal(deploy.getDeployJob('l8-triggered')?.stage, 'triggered');
    // Retry is not blocked by the restored queued job.
    hangPush = true;
    try {
      const retry = await deploy.startDeploy({ sessionId: 'session_test', repo: 'alice/queued-shop' });
      assert.notEqual(retry.id, 'l8-queued', 'retry must start a new job, not return the dead queued one');
    } finally {
      hangPush = false;
      for (const r of hangResolvers.splice(0)) r();
      await new Promise((r) => setTimeout(r, 200));
      deploy.clearDeployJobsForTests();
    }
  });

  await check('L9: deployStatus counts env hook only for owner; own record counts for foreign pairing', async () => {
    resetStores(); await resetFiles();
    process.env.RENDER_DEPLOY_HOOK_URL = HOOK_URL;
    try {
      const foreign = await deploy.deployStatus({ repo: 'alice/no-record-shop', pairingId: FOREIGN_PAIRING });
      assert.equal(foreign.deployHookConfigured, false, 'foreign pairing must not see the owner env hook as set');
      const anon = await deploy.deployStatus({ repo: 'alice/no-record-shop' });
      assert.equal(anon.deployHookConfigured, false, 'null pairing must not see the owner env hook as set');
      const owner = await deploy.deployStatus({ repo: 'alice/no-record-shop', pairingId: OWNER_PAIRING });
      assert.equal(owner.deployHookConfigured, true, 'owner pairing keeps the env hook signal');
      await deploy.storeDeployServiceRecord({
        serviceId: 'srv-foreign', repo: 'alice/foreign-shop', branch: 'main',
        pairingId: FOREIGN_PAIRING, createdAtMs: 1, updatedAtMs: 1, schemaVersion: 1,
      });
      const foreignOwn = await deploy.deployStatus({ repo: 'alice/foreign-shop', pairingId: FOREIGN_PAIRING });
      assert.equal(foreignOwn.deployHookConfigured, true, 'foreign pairing\'s own record must count');
    } finally { process.env.RENDER_DEPLOY_HOOK_URL = ''; }
  });

  await check('L10: dashboardUrl encodes a poisoned serviceId', async () => {
    resetStores(); await resetFiles();
    hookCalls = 0;
    process.env.RENDER_API_KEY = '';
    process.env.RENDER_DEPLOY_HOOK_URL = HOOK_URL;
    process.env.RENDER_SERVICE_ID = 'srv/../evil?x=1';
    try {
      const job = await deploy.startDeploy({ sessionId: 'session_test', repo: 'test-user/dash-shop', pairingId: OWNER_PAIRING });
      const done = await waitStage(job.id, ['triggered', 'error', 'setup-needed']);
      assert.equal(done.stage, 'triggered', done.error || done.message);
      assert.equal(done.dashboardUrl, 'https://dashboard.render.com/web/srv%2F..%2Fevil%3Fx%3D1');
    } finally {
      process.env.RENDER_DEPLOY_HOOK_URL = '';
      process.env.RENDER_SERVICE_ID = '';
    }
    const src = await fs.readFile(path.join(ORIGINAL_CWD, 'server/agent/deployService.ts'), 'utf-8');
    assert.doesNotMatch(src, /dashboard\.render\.com\/web\/\$\{serviceId\}/, 'no raw serviceId interpolation may remain');
  });

  await check('L7: invalid deploy fails immediately instead of queueing behind running deploys', async () => {
    resetStores(); await resetFiles();
    hangPush = true;
    const running: DeployJob[] = [];
    try {
      for (let i = 0; i < deploy.MAX_CONCURRENT_DEPLOYS; i++) {
        running.push(await deploy.startDeploy({ sessionId: 'session_test', repo: `alice/busy-${String(i)}`, pairingId: OWNER_PAIRING }));
      }
      await new Promise((r) => setTimeout(r, 100));
      const invalid = await deploy.startDeploy({ sessionId: 'session_test', repo: 'bad repo!', pairingId: OWNER_PAIRING });
      assert.equal(invalid.stage, 'error', 'invalid repo must fail at once, not queue for a slot');
      const noSession = await deploy.startDeploy({ repo: 'alice/valid-shop', pairingId: OWNER_PAIRING });
      assert.equal(noSession.stage, 'error', 'missing built project must fail at once, not queue');
    } finally {
      hangPush = false;
      for (const r of hangResolvers.splice(0)) r();
      await new Promise((r) => setTimeout(r, 500));
      deploy.clearDeployJobsForTests();
    }
  });
} finally {
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true });
  globalThis.fetch = realFetch;
  deploy.setDeployServicesCloudHandleForTests(null);
  (deploy as unknown as { setDeployPollIntervalForTests?: (ms: number | null) => void })
    .setDeployPollIntervalForTests?.(null);
}

if (failures.length > 0) {
  console.error(`r2p3-s10-deploy-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r2p3-s10-deploy-fixes: all ${String(checks)} checks passed`);
