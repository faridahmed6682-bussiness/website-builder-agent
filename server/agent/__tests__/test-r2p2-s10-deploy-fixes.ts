// Round-2 Pass-2 slice 10 fixes (2026-12-11) — deploy cluster.
//
// Run: npx tsx server/agent/__tests__/test-r2p2-s10-deploy-fixes.ts
//
//   M1  execDeploySite checks session ownership (static pin — the
//       function is not exported; mirrors execBoltActions).
//   M2  restore: newest blocking job wins the guard; mid-run
//       conversion persisted with hold from the ORIGINAL updatedAt;
//       server.ts awaits restore before listen (static pin).
//   M3  undefined fields stripped before Firestore set() (fake
//       throws on undefined, like the Admin SDK).
//   L1  per-job persist chain: snapshots land in call order.
//   L2  bare vs qualified repo names share the guard; branch case
//       does not collide.
//   L3  legacy-hook `triggered` holds ~2 min, message says so
//       (owner pairing — C1b: a null pairing is refused earlier).
//   L4  active-deploy cap refuses beyond MAX_ACTIVE_DEPLOYS.
//   L5/L6 restore cap exempts in-flight jobs.
//   L7  doc keys injective; identity checked on fetch.
//   L8  409 re-attach adopts the in-flight first deploy.
//   L9  non-JSON/shape-less 200s are failures, branch confirmed.
//   L10 poll ids URL-encoded.
//   L11 newer Firestore record wins over a stale file copy.
//   L12 failed extra pages surface as partialFailure.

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
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2p2-s10-'));
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_test'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_test', 'index.html'), '<!doctype html><title>test</title>\n', 'utf-8');
process.chdir(TMP_DIR);

const deploy = await import('../deployService.ts');
const render = await import('../renderApi.ts');
const { autoDeployWebsiteFromText } = await import('../websiteDeployer.ts');
// C1b: the legacy env GitHub token and the legacy deploy hook are
// owner-pairing-only — a null/malformed pairing resolves no token
// and never fires the hook. The legacy-hook check (L3) therefore
// runs as a recorded owner pairing (isolated registry file, same
// pattern as test-deploy-status.ts); a null pairing must be refused.
const OWNER_PAIRING = 'e5'.repeat(16);
const { registerPairing, setPairingRegistryFileForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');
setPairingRegistryFileForTests(path.join(TMP_DIR, 'pairings-r2p2-s10-test.json'));
setPairingRegistryMirrorForTests(null);
registerPairing(OWNER_PAIRING); // first registration claims ownership
import type { Firestore } from 'firebase-admin/firestore';
import type { DeployJob } from '../deployService.ts';

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Fake Firestore: set() throws on undefined values (Admin SDK
// behaviour, M3); optional per-set delays (L1 ordering).
class FakeRef {
  constructor(private readonly store: Map<string, unknown>, private readonly p: string, private readonly delays: number[]) {}
  collection(name: string): FakeRef { return new FakeRef(this.store, `${this.p}/${name}`, this.delays); }
  doc(id: string): FakeRef { return new FakeRef(this.store, `${this.p}/${id}`, this.delays); }
  get(): Promise<{ exists: boolean; data: () => unknown; docs: Array<{ data: () => unknown }> }> {
    const data = this.store.get(this.p);
    const prefix = `${this.p}/`;
    const docs: Array<{ data: () => unknown }> = [];
    for (const [k, v] of this.store) {
      if (k.startsWith(prefix) && !k.slice(prefix.length).includes('/')) docs.push({ data: () => v });
    }
    return Promise.resolve({ exists: data !== undefined, data: () => data, docs });
  }
  async set(data: Record<string, unknown>): Promise<void> {
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) throw new Error(`Firestore set() rejected undefined field "${k}"`);
    }
    const delay = this.delays.shift() ?? 0;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    this.store.set(this.p, { ...data });
  }
  delete(): Promise<void> { this.store.delete(this.p); return Promise.resolve(); }
}
class FakeFirestore {
  readonly store = new Map<string, unknown>();
  readonly delays: number[] = [];
  collection(name: string): FakeRef { return new FakeRef(this.store, name, this.delays); }
}
const fakeDb = new FakeFirestore();
deploy.setDeployServicesCloudHandleForTests({ db: fakeDb as unknown as Firestore, uid: 'test-uid' });

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// fetch stub: GitHub (hang or succeed) + legacy hook.
let hangPush = false;
let hookCalls = 0;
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
      if (hangPush) return new Promise<Response>(() => {});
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
  return Promise.resolve(jsonResponse(404, { message: 'unexpected URL in test stub' }));
}) as typeof fetch;

async function waitStage(jobId: string, stages: string[]): Promise<DeployJob> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const job = deploy.getDeployJob(jobId);
    if (job && stages.includes(job.stage)) return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} stuck at ${job?.stage ?? 'missing'}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function seedJob(job: Partial<DeployJob> & { id: string }): DeployJob {
  const now = new Date().toISOString();
  return {
    stage: 'live', message: 'seeded', pairingId: null,
    createdAt: now, updatedAt: now, ...job,
  } as DeployJob;
}

try {
  await check('M1: execDeploySite ownership-checks the effective session (static pin)', async () => {
    const src = await fs.readFile(path.join(ORIGINAL_CWD, 'server/agent/nexusTools.ts'), 'utf-8');
    const fn = src.slice(src.indexOf('async function execDeploySite'), src.indexOf('async function execWebSearch'));
    assert.match(fn, /ensureSessionAccess\(sessionId, execCtx\?\.pairingId \?\? null\)/);
  });

  await check('M2: server.ts awaits restoreDeployJobs before listen (static pin)', async () => {
    const src = await fs.readFile(path.join(ORIGINAL_CWD, 'server.ts'), 'utf-8');
    assert.match(src, /await restoreDeployJobs\(\)/);
    assert.doesNotMatch(src, /void restoreDeployJobs\(\)/);
  });

  await check('M3: cleanForFirestore strips undefined; persist/store survive an undefined-rejecting Firestore', async () => {
    assert.deepEqual(deploy.cleanForFirestore({ a: 1, b: undefined, c: null }), { a: 1, c: null });
    const job = seedJob({ id: 'm3-job', stage: 'triggered', guardKey: undefined, liveUrl: undefined, setupNeeded: undefined });
    await deploy.persistDeployJob(job);
    const stored = fakeDb.store.get('nexus_users/test-uid/deployJobs/m3-job') as Record<string, unknown>;
    assert.ok(stored, 'job with undefined fields must reach Firestore, not the ephemeral file');
    assert.ok(!('liveUrl' in stored) && !('guardKey' in stored));
    await deploy.storeDeployServiceRecord({
      serviceId: 'srv-m3', repo: 'alice/m3-shop', branch: 'main', pairingId: null,
      serviceUrl: undefined, createdAtMs: 1, updatedAtMs: 2, schemaVersion: 1,
    });
    const key = deploy.deployServiceDocKey('alice/m3-shop', 'main', null);
    assert.ok(fakeDb.store.has(`nexus_users/test-uid/deployServices/${key}`), 'record with undefined serviceUrl must reach Firestore');
  });

  await check('L1: per-job persists land in call order even when the first write is slow', async () => {
    const job = seedJob({ id: 'l1-job', stage: 'deploying' });
    fakeDb.delays.push(80, 0);
    const first = deploy.persistDeployJob(job);
    job.stage = 'live';
    const second = deploy.persistDeployJob(job);
    await Promise.all([first, second]);
    const stored = fakeDb.store.get('nexus_users/test-uid/deployJobs/l1-job') as Record<string, unknown>;
    assert.equal(stored.stage, 'live', 'the slow older snapshot must not overwrite the newer stage');
  });

  await check('M2: restore guard goes to the NEWEST blocking job, not the expired older one', async () => {
    const guardKey = 'legacy__alice/guard-shop__main';
    const old = seedJob({
      id: 'm2-old', stage: 'triggered', guardKey, repo: 'alice/guard-shop', branch: 'main',
      updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      guardHoldUntil: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    });
    const fresh = seedJob({
      id: 'm2-fresh', stage: 'triggered', guardKey, repo: 'alice/guard-shop', branch: 'main',
      guardHoldUntil: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });
    fakeDb.store.set(`nexus_users/test-uid/deployJobs/${old.id}`, { ...old });
    fakeDb.store.set(`nexus_users/test-uid/deployJobs/${fresh.id}`, { ...fresh });
    deploy.clearDeployJobsForTests();
    await deploy.restoreDeployJobs();
    assert.equal(deploy.deployInFlightGuardForTests(guardKey), 'm2-fresh');
    const retry = await deploy.startDeploy({ sessionId: 'session_test', repo: 'alice/guard-shop' });
    assert.equal(retry.id, 'm2-fresh', 'retry must return the still-held job');
    deploy.clearDeployJobsForTests();
  });

  await check('M2: mid-run conversion is persisted; hold derives from original updatedAt across restarts', async () => {
    const originalUpdated = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const job = seedJob({
      id: 'm2-midrun', stage: 'deploying', guardKey: 'legacy__alice/midrun__main',
      repo: 'alice/midrun', branch: 'main', updatedAt: originalUpdated,
      // R2-P3-S10-L8: this job had triggered a Render deploy.
      renderTriggered: true,
    });
    fakeDb.store.set(`nexus_users/test-uid/deployJobs/${job.id}`, { ...job });
    deploy.clearDeployJobsForTests();
    await deploy.restoreDeployJobs();
    const restored = deploy.getDeployJob('m2-midrun');
    assert.equal(restored?.stage, 'triggered');
    const expectedHold = new Date(Date.parse(originalUpdated) + deploy.TRIGGERED_DEPLOY_GUARD_TTL_MS).toISOString();
    assert.equal(restored?.guardHoldUntil, expectedHold, 'hold must not refresh on restart');
    // Flush the conversion persist, restart again: same hold.
    await deploy.persistDeployJob(restored!);
    const stored = fakeDb.store.get('nexus_users/test-uid/deployJobs/m2-midrun') as Record<string, unknown>;
    assert.equal(stored.stage, 'triggered', 'conversion must be persisted');
    deploy.clearDeployJobsForTests();
    await deploy.restoreDeployJobs();
    assert.equal(deploy.getDeployJob('m2-midrun')?.guardHoldUntil, expectedHold);
    deploy.clearDeployJobsForTests();
  });

  await check('L6: restore cap keeps an old in-flight job among 55 newer terminal jobs', async () => {
    for (let i = 0; i < 55; i++) {
      const j = seedJob({ id: `l6-term-${String(i)}`, stage: 'live' });
      fakeDb.store.set(`nexus_users/test-uid/deployJobs/${j.id}`, { ...j });
    }
    const running = seedJob({
      id: 'l6-running', stage: 'deploying', repo: 'alice/l6', branch: 'main',
      updatedAt: new Date(Date.now() - 4 * 60 * 1000).toISOString(),
    });
    fakeDb.store.set(`nexus_users/test-uid/deployJobs/${running.id}`, { ...running });
    deploy.clearDeployJobsForTests();
    await deploy.restoreDeployJobs();
    assert.ok(deploy.getDeployJob('l6-running'), 'in-flight job must survive the restore cap');
    deploy.clearDeployJobsForTests();
  });

  await check('L7: doc keys are injective and fetched identity is verified', async () => {
    assert.notEqual(
      deploy.deployServiceDocKey('alice/shop', 'feature/x', null),
      deploy.deployServiceDocKey('alice/shop', 'feature_x', null),
    );
    assert.notEqual(
      deploy.deployServiceDocKey('alice/my.shop', 'main', null),
      deploy.deployServiceDocKey('alice/my_shop', 'main', null),
    );
    // A record under the colliding old key for feature_x must not be
    // returned for feature/x.
    fakeDb.store.set('nexus_users/test-uid/deployServices/legacy__alice__shop__feature_x', {
      serviceId: 'srv-other-branch', repo: 'alice/shop', branch: 'feature_x',
      pairingId: null, createdAtMs: 1, updatedAtMs: 1, schemaVersion: 1,
    });
    assert.equal(await deploy.getDeployServiceRecord('alice/shop', 'feature/x', null), null);
    const mine = await deploy.getDeployServiceRecord('alice/shop', 'feature_x', null);
    assert.equal(mine?.serviceId, 'srv-other-branch', 'the matching legacy record still resolves');
  });

  await check('L11: a newer Firestore record wins over a stale file copy', async () => {
    await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
    const key = deploy.deployServiceDocKey('alice/l11-shop', 'main', null);
    await fs.writeFile(path.join(TMP_DIR, 'data', 'deploy-services.json'), JSON.stringify({
      [key]: { serviceId: 'srv-stale', repo: 'alice/l11-shop', branch: 'main', pairingId: null, createdAtMs: 1, updatedAtMs: 1, schemaVersion: 1 },
    }), 'utf-8');
    fakeDb.store.set(`nexus_users/test-uid/deployServices/${key}`, {
      serviceId: 'srv-newer', repo: 'alice/l11-shop', branch: 'main', pairingId: null,
      createdAtMs: 1, updatedAtMs: 9999, schemaVersion: 1,
    });
    const got = await deploy.getDeployServiceRecord('alice/l11-shop', 'main', null);
    assert.equal(got?.serviceId, 'srv-newer');
  });

  await check('L9: non-JSON / shape-less list 200s throw instead of reading as empty', async () => {
    const garbage = (() => Promise.resolve(new Response('<html>oops</html>', { status: 200 }))) as typeof fetch;
    await assert.rejects(() => render.findRenderServiceByName('k', 'shop', { repoUrl: 'https://github.com/alice/shop', branch: 'main' }, garbage), /Could not list Render services/);
    const shapeless = (() => Promise.resolve(jsonResponse(200, {}))) as typeof fetch;
    await assert.rejects(() => render.listRenderServices('k', shapeless), /unexpected response shape/);
    const empty = (() => Promise.resolve(new Response('', { status: 200 }))) as typeof fetch;
    await assert.rejects(() => render.listRenderServices('k', empty), /unexpected response shape/);
  });

  await check('L9: checkRenderService shape-less 200 is unknown; branch must be confirmed to re-attach', async () => {
    const garbage = (() => Promise.resolve(new Response('nope', { status: 200 }))) as typeof fetch;
    assert.equal((await render.checkRenderService('k', 'srv-1', garbage)).state, 'unknown');
    const noService = (() => Promise.resolve(jsonResponse(200, {}))) as typeof fetch;
    assert.equal((await render.checkRenderService('k', 'srv-1', noService)).state, 'unknown');
    // List candidate has the repo but NO branch; GET confirms a
    // DIFFERENT branch -> no re-attach. GET confirming main -> match.
    const mk = (checkBranch: string | undefined): typeof fetch => ((input: unknown) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === 'https://api.render.com/v1/services?limit=100') {
        return Promise.resolve(jsonResponse(200, [
          { service: { id: 'srv-b', name: 'alice-shop', type: 'static_site', repo: 'https://github.com/alice/shop' } },
        ]));
      }
      return Promise.resolve(jsonResponse(200, {
        service: { id: 'srv-b', name: 'alice-shop', repo: 'https://github.com/alice/shop', branch: checkBranch },
      }));
    }) as typeof fetch;
    assert.equal(await render.findRenderServiceByName('k', 'alice-shop', { repoUrl: 'https://github.com/alice/shop', branch: 'main' }, mk('dev')), null);
    assert.equal(await render.findRenderServiceByName('k', 'alice-shop', { repoUrl: 'https://github.com/alice/shop', branch: 'main' }, mk(undefined)), null);
    assert.equal((await render.findRenderServiceByName('k', 'alice-shop', { repoUrl: 'https://github.com/alice/shop', branch: 'main' }, mk('main')))?.id, 'srv-b');
  });

  await check('L8: 409 re-attach adopts the in-flight first deploy', async () => {
    const stub = ((input: unknown, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (url === 'https://api.render.com/v1/owners') return Promise.resolve(jsonResponse(200, [{ owner: { id: 'own-1', type: 'user' }, cursor: 'c' }]));
      if (url === 'https://api.render.com/v1/services' && method === 'POST') return Promise.resolve(jsonResponse(409, { message: 'taken' }));
      if (url === 'https://api.render.com/v1/services?limit=100') {
        return Promise.resolve(jsonResponse(200, [
          { service: { id: 'srv-winner', name: 'alice-shop', type: 'static_site', repo: 'https://github.com/alice/shop', branch: 'main', serviceDetails: { url: 'https://shop.onrender.com' } } },
        ]));
      }
      if (url === 'https://api.render.com/v1/services/srv-winner/deploys?limit=1') {
        return Promise.resolve(jsonResponse(200, [{ deploy: { id: 'dep-winner', status: 'build_in_progress' }, cursor: 'c' }]));
      }
      return Promise.resolve(jsonResponse(404, { message: 'not found' }));
    }) as typeof fetch;
    const created = await render.createStaticSite('k', { name: 'alice-shop', repoUrl: 'https://github.com/alice/shop', branch: 'main' }, stub);
    assert.equal(created.service.id, 'srv-winner');
    assert.equal(created.reattached, true);
    assert.equal(created.deployId, 'dep-winner', 'caller polls the adopted deploy instead of triggering a second');
  });

  await check('L10: pollRenderDeploy URL-encodes service/deploy ids', async () => {
    let seenUrl = '';
    const orig = globalThis.fetch;
    globalThis.fetch = ((input: unknown) => {
      seenUrl = input instanceof Request ? input.url : String(input);
      return Promise.resolve(jsonResponse(200, { deploy: { status: 'live' } }));
    }) as typeof fetch;
    try {
      const res = await deploy.pollRenderDeploy('srv/../evil?x=1', 'dep/2', 'k', 1);
      assert.equal(res.outcome, 'live');
      assert.equal(seenUrl, 'https://api.render.com/v1/services/srv%2F..%2Fevil%3Fx%3D1/deploys/dep%2F2');
    } finally {
      globalThis.fetch = orig;
    }
  });

  await check('L12: a failed extra page surfaces as partialFailure, not silent success', async () => {
    const sessionId = 'l12-session';
    await fs.mkdir(path.join(TMP_DIR, 'projects', sessionId, 'about.html'), { recursive: true });
    const page = (title: string, body: string): string =>
      `<!DOCTYPE html>\n<html><head><title>${title}</title></head><body><h1>${body}</h1><p>${'x'.repeat(80)}</p></body></html>`;
    const text = '```html\n' + page('Home', 'home') + '\n```\n```html\n' + page('About', 'about') + '\n```';
    const result = await autoDeployWebsiteFromText(text, sessionId);
    assert.equal(result.success, true, 'entry page still deploys');
    assert.match(result.partialFailure || '', /about\.html/, 'failed extra page must be reported');
  });

  await check('L3: legacy-hook triggered holds ~2 minutes and the message says so', async () => {
    process.env.RENDER_API_KEY = '';
    process.env.RENDER_DEPLOY_HOOK_URL = HOOK_URL;
    hangPush = false;
    try {
      // C1b: a null pairing gets neither the env GitHub token nor
      // the owner's hook — refused as not-connected, hook unfired,
      // and the setup steps must not offer the GITHUB_TOKEN env var
      // (a non-owner cannot set a server env var at all).
      deploy.clearDeployJobsForTests();
      const anonJob = await deploy.startDeploy({ sessionId: 'session_test', repo: 'test-user/legacy-shop' });
      const anon = await waitStage(anonJob.id, ['triggered', 'error', 'setup-needed']);
      assert.equal(anon.stage, 'setup-needed', anon.error || anon.message);
      assert.match(anon.error || '', /GitHub is not connected/, 'C1b: null pairing must not resolve the env token');
      assert.doesNotMatch((anon.setupNeeded || []).join(' '), /GITHUB_TOKEN/, 'C1b: env-var alternative is owner-only');
      assert.equal(hookCalls, 0, 'C1b: null pairing must never fire the legacy hook');
      // The owner pairing keeps the legacy flow: env token push,
      // then the hook, landing in `triggered` with the ~2min hold.
      deploy.clearDeployJobsForTests();
      const before = Date.now();
      const job = await deploy.startDeploy({ sessionId: 'session_test', repo: 'test-user/legacy-shop', pairingId: OWNER_PAIRING });
      const done = await waitStage(job.id, ['triggered', 'error', 'setup-needed']);
      assert.equal(done.stage, 'triggered', done.error || done.message);
      assert.equal(hookCalls, 1, 'owner deploy must fire the legacy hook exactly once');
      assert.ok(done.guardHoldUntil, 'explicit hold expiry must be set');
      const holdMs = Date.parse(done.guardHoldUntil!) - before;
      assert.ok(holdMs > 60_000 && holdMs <= deploy.UNTRACKED_DEPLOY_GUARD_TTL_MS + 30_000, `hold ${String(holdMs)}ms must be ~2min, not 30`);
      assert.match(done.message, /held for 2 minutes/);
    } finally {
      process.env.RENDER_DEPLOY_HOOK_URL = '';
      deploy.clearDeployJobsForTests();
    }
  });

  await check('L2: bare and qualified names share the guard; branch case stays distinct', async () => {
    hangPush = true;
    deploy.clearDeployJobsForTests();
    const bare = await deploy.startDeploy({ sessionId: 'session_test', repo: 'guard-bare-shop' });
    const qualified = await deploy.startDeploy({ sessionId: 'session_test', repo: 'alice/guard-bare-shop' });
    assert.equal(qualified.id, bare.id, 'alice/guard-bare-shop must not double-deploy against bare guard-bare-shop');
    const mainJob = await deploy.startDeploy({ sessionId: 'session_test', repo: 'alice/case-shop', branch: 'main' });
    const capitalJob = await deploy.startDeploy({ sessionId: 'session_test', repo: 'alice/case-shop', branch: 'Main' });
    assert.notEqual(capitalJob.id, mainJob.id, 'Main and main are different branches');
    deploy.clearDeployJobsForTests();
  });

  // Last: fills the active cap with hanging deploys (slots never free).
  await check('L4: deploys beyond the active cap are refused with an error job', async () => {
    hangPush = true;
    deploy.clearDeployJobsForTests();
    let last: DeployJob | undefined;
    for (let i = 0; i <= deploy.MAX_ACTIVE_DEPLOYS; i++) {
      last = await deploy.startDeploy({ sessionId: 'session_test', repo: `alice/cap-${String(i)}` });
    }
    assert.equal(last?.stage, 'error');
    assert.match(last?.message || '', /Too many deploys/);
  });
} finally {
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  globalThis.fetch = realFetch;
  deploy.setDeployServicesCloudHandleForTests(null);
}

if (failures.length > 0) {
  console.error(`r2p2-s10-deploy-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r2p2-s10-deploy-fixes: all ${String(checks)} checks passed`);
