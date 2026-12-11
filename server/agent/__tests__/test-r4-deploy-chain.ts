// Final audit Round 4 — deploy chain (slice 02): F1–F10.
//
// Run: npx tsx server/agent/__tests__/test-r4-deploy-chain.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services: global fetch is stubbed for the GitHub API (Octokit
// push) and the Render API; Firestore is an in-memory fake injected via
// setDeployServicesCloudHandleForTests / setCloudHandleForTests, whose
// delete() can be made to fail on demand; deploy-service records for
// the file cases live in the temp cwd's data/deploy-services.json.
// Every check is a NEGATIVE CONTROL — it FAILS on the old behaviour
// and passes only with the fix.
//
//   F1  /api/github/status no longer falls back to the owner's
//       GITHUB_TOKEN for a second pairing (route now resolves via
//       getGitHubToken; proven at the function level + a source
//       audit of the handler, same pattern as the L-R2-4 checks).
//   F2  /api/github/sync: same bypass closed (same proof shape).
//   F3  a failed Firestore delete is REPORTED (false) and the file
//       copy is kept — the record/token is still readable afterwards
//       instead of silently resurrecting after a claimed success.
//   F4  the setup-needed steps for a non-legacy pairing no longer
//       offer the impossible GITHUB_TOKEN alternative (legacy keeps
//       it); the Deploy dialog hint drops it too.
//   F5  the L-R2-12 refusal redirects to /?github=error= on
//       /oauth/start and /oauth/callback instead of raw 500 JSON.
//   F6  localhost.evil.com / 127.0.0.1.evil.com no longer count as
//       local (exact bare-host match, port stripped).
//   F7  a transient Render GET failure ('unknown') in re-attach is
//       retried once and then REFUSES to create a duplicate (throws)
//       instead of counting as "no service exists".
//   F8  an exact owner-qualified repo match wins over a bare-name
//       suffix match, in either store.
//   F9  resumeJobPoll stops on any non-OK status with an explanation
//       instead of silently keeping the stale job (Deploy disabled).
//   F10 sanitisation can no longer collapse two repos onto one Render
//       name (hash suffix when cleaning changes the name; 64-char cap);
//       the 409 message still names the derived service.
// Regression: legacy-name re-attach still works (via the candidates
//   list), and the no-loop file fallback still re-stores exactly once.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SERVER_AUTH_TOKEN = 'test-server-auth-token-for-r4-deploy-chain';
process.env.GITHUB_TOKEN = 'ghp_fake-env-token-for-tests';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = '';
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
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r4-deploy-chain-'));
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_test'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_test', 'index.html'), '<!doctype html><title>test</title>\n', 'utf-8');
process.chdir(TMP_DIR);

const {
  getDeployJob,
  getDeployServiceRecord,
  storeDeployServiceRecord,
  deleteDeployServiceRecord,
  findDeployServiceRecordForRepo,
  setDeployServicesCloudHandleForTests,
  startDeploy,
  deriveRenderServiceNames,
  deployServiceDocKey,
} = await import('../deployService.ts');
const { findRenderServiceByName, checkRenderService } = await import('../renderApi.ts');
const { resolveGitHubToken } = await import('../githubPush.ts');
const {
  storeGitHubToken, storeLegacyGitHubTokenForTests,
  readStoredGitHubToken,
  deleteStoredGitHubToken,
  disconnectGitHubToken,
  getGitHubToken,
  getGitHubConnection,
  getOAuthCallbackUrl,
  setCloudHandleForTests,
} = await import('../githubAuth.ts');
const { oauthRefusalRedirectTarget } = await import('../../../server.ts');
import type { Firestore } from 'firebase-admin/firestore';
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
// log of every set path (no-loop proof) and a switch to make delete()
// fail, so the F3 atomicity behaviour can be proven.
// ---------------------------------------------------------------------------
const firestoreSetLog: string[] = [];
const firestoreBehaviour = { failDeletes: false };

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
    if (firestoreBehaviour.failDeletes) return Promise.reject(new Error('Firestore unavailable (test)'));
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
// check. Every Render create is recorded.
// ---------------------------------------------------------------------------
const renderCalls: Array<{ method: string; url: string; body: unknown }> = [];
const createdServiceNames: string[] = [];

const behaviour = {
  /** GET /v1/owners list. */
  owners: [
    { owner: { id: 'tea-9', type: 'team', name: 'team-ws' }, cursor: 'c1' },
    { owner: { id: 'own-1', type: 'user', name: 'test' }, cursor: 'c2' },
  ] as unknown[],
  /** GET /v1/services/<id>: service body, or 'missing' for 404. */
  serviceById: new Map<string, Record<string, unknown> | 'missing'>(),
  /** Leading GET /v1/services/<id> calls that fail with 500 first. */
  serviceGetFailures: 0,
  /** Leading GET /v1/services?limit=100 list calls that fail with 500 first. */
  serviceListFailures: 0,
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
      if (behaviour.serviceListFailures > 0) {
        behaviour.serviceListFailures -= 1;
        return Promise.resolve(jsonResponse(500, { message: 'Server Error' }));
      }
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
      if (behaviour.serviceGetFailures > 0) {
        behaviour.serviceGetFailures -= 1;
        return Promise.resolve(jsonResponse(500, { message: 'Server Error' }));
      }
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
      return Promise.resolve(jsonResponse(201, {}));
    }
    const updateRef = url.match(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/git\/refs\/heads(?:%2F|\/)(.+)$/);
    if (updateRef && method === 'PATCH') {
      return Promise.resolve(jsonResponse(200, {}));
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

function resetStores(): void {
  fakeDb.store.clear();
  firestoreBehaviour.failDeletes = false;
  behaviour.serviceById.clear();
  behaviour.serviceList = [];
  behaviour.serviceGetFailures = 0;
  behaviour.serviceListFailures = 0;
  behaviour.poll = 'live';
}

const PAIRING = 'bb'.repeat(16); // a valid 32-hex pairing id, no stored token
// C1b: the legacy stored token + env fallback are owner-pairing-only,
// so every "legacy owner" leg below runs as a recorded owner pairing
// (isolated registry in the temp cwd; first registration = owner).
const OWNER_PAIRING = 'aa'.repeat(16);
const { registerPairing, setPairingRegistryFileForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');
setPairingRegistryFileForTests(path.join(TMP_DIR, 'data', 'pairings.json'));
setPairingRegistryMirrorForTests(null);
registerPairing(OWNER_PAIRING);
registerPairing(PAIRING);
const LEGACY_REC: DeployServiceRecord = {
  serviceId: 'srv-carol',
  repo: 'carol/shop',
  branch: 'main',
  pairingId: null,
  serviceUrl: 'https://carol-shop.onrender.com',
  createdAtMs: 1700000000000,
  updatedAtMs: 1700000000000,
  schemaVersion: 1,
};

function recordFor(repo: string, serviceId: string): DeployServiceRecord {
  return {
    serviceId,
    repo,
    branch: 'main',
    pairingId: null,
    createdAtMs: 1700000000000,
    updatedAtMs: 1700000000000,
    schemaVersion: 1,
  };
}

// ---------------------------------------------------------------------------
// F1 + F2 — the status/sync routes resolve via getGitHubToken (legacy-only
// env fallback). Function level: a pairing with no stored token gets
// nothing even with GITHUB_TOKEN set; the legacy owner still gets it.
// Route level: source audit of both handlers (same pattern as the
// L-R2-4 DeployButton checks in test-r3-deploy-chain.ts).
// ---------------------------------------------------------------------------
await check('R4-F1: getGitHubToken gives a pairing with no stored token nothing, even with GITHUB_TOKEN set', async () => {
  assert.equal(process.env.GITHUB_TOKEN, 'ghp_fake-env-token-for-tests', 'test env must set the env token');
  const paired = await getGitHubToken(PAIRING);
  assert.equal(paired, null, 'a second pairing must not inherit the owner env token');
  const conn = await getGitHubConnection(PAIRING);
  assert.equal(conn.connected, false, 'the pairing must report not-connected');
  assert.equal(await getGitHubToken(null), null, 'C1b: a null pairing gets no env token');
  const legacy = await getGitHubToken(OWNER_PAIRING);
  assert.ok(legacy, 'the owner pairing still gets the env token');
  assert.equal(legacy.source, 'env');
});

{
  const serverSrc = fsSync.readFileSync(path.join(HERE, '../../../server.ts'), 'utf-8');
  await check('R4-F1: /api/github/status resolves via getGitHubTokenWithError, with no env-token fallback in the handler', () => {
    const start = serverSrc.indexOf('// GitHub Status');
    const end = serverSrc.indexOf('// Verify Personal Access Token', start);
    assert.ok(start >= 0 && end > start, 'status handler not found');
    const handler = serverSrc.slice(start, end);
    // getGitHubTokenWithError is getGitHubToken plus the per-read error
    // (M1) — same shared resolver, same legacy-only env rule.
    assert.ok(handler.includes('getGitHubTokenWithError(resolvePairingId(req))'), 'status must resolve through getGitHubTokenWithError');
    assert.ok(!handler.includes('process.env.GITHUB_TOKEN'), 'status handler must not read process.env.GITHUB_TOKEN');
  });
  await check('R4-F2: /api/github/sync resolves via getGitHubToken, with no env-token fallback in the handler', () => {
    const start = serverSrc.indexOf('// GitHub Full Sync');
    const end = serverSrc.indexOf('// Firebase Status', start);
    assert.ok(start >= 0 && end > start, 'sync handler not found');
    const handler = serverSrc.slice(start, end);
    assert.ok(handler.includes('getGitHubToken(resolvePairingId(req))'), 'sync must resolve through getGitHubToken');
    assert.ok(!handler.includes('process.env.GITHUB_TOKEN'), 'sync handler must not read process.env.GITHUB_TOKEN');
    assert.ok(handler.includes("res.status(401).json({ error: 'GitHub Personal Access Token is required.' })"), 'sync must still 401 when no token resolves');
  });
}

// ---------------------------------------------------------------------------
// F4 — pairing-aware "not connected" wording: the env-var alternative
// is impossible for a second pairing, so it must not be offered.
// ---------------------------------------------------------------------------
await check('R4-F4: resolveGitHubToken for a pairing never mentions GITHUB_TOKEN; legacy still does', async () => {
  await assert.rejects(
    resolveGitHubToken(undefined, PAIRING),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(/^GitHub is not connected/.test(msg), `pairing message must keep the setup-needed prefix, was: ${msg}`);
      assert.ok(!msg.includes('GITHUB_TOKEN'), `pairing message must not offer the env var, was: ${msg}`);
      assert.ok(msg.includes('Connect GitHub'), 'pairing message must point at the Connect GitHub button');
      return true;
    },
  );
  // The legacy leg needs the env token cleared, or the legacy owner
  // resolves it and there is nothing to reject with.
  const savedEnv = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = '';
  try {
    await assert.rejects(
      resolveGitHubToken(undefined, OWNER_PAIRING),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        // The legacy owner CAN set the env var, so the alternative stays.
        assert.ok(msg.includes('GITHUB_TOKEN'), `legacy message keeps the env-var alternative, was: ${msg}`);
        return true;
      },
    );
  } finally {
    process.env.GITHUB_TOKEN = savedEnv;
  }
});

await check('R4-F4: second-pairing deploy ends setup-needed WITHOUT the impossible GITHUB_TOKEN step; legacy keeps it', async () => {
  const pairedJob = await startDeploy({ sessionId: 'session_test', repo: 'alice/shop', pairingId: PAIRING });
  const pairedStage = await waitForTerminal(pairedJob.id);
  assert.equal(pairedStage, 'setup-needed', `paired deploy must end setup-needed, was ${pairedStage}`);
  const paired = getDeployJob(pairedJob.id);
  assert.ok(paired?.setupNeeded, 'paired setup-needed job must carry steps');
  assert.ok(paired.setupNeeded.join(' ').includes('Connect GitHub'), 'paired steps must point at Connect GitHub');
  assert.ok(!paired.setupNeeded.join(' ').includes('GITHUB_TOKEN'), `paired steps must not offer GITHUB_TOKEN, were: ${paired.setupNeeded.join(' | ')}`);

  // Legacy leg: with the env token cleared the legacy owner also has no
  // token, so the same catch fires — and for legacy the env-var step is
  // real, so it must still be there.
  const savedEnv = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = '';
  try {
    const legacyJob = await startDeploy({ sessionId: 'session_test', repo: 'alice/shop', pairingId: OWNER_PAIRING });
    const legacyStage = await waitForTerminal(legacyJob.id);
    assert.equal(legacyStage, 'setup-needed', `legacy deploy must end setup-needed, was ${legacyStage}`);
    const legacy = getDeployJob(legacyJob.id);
    assert.ok(legacy?.setupNeeded, 'legacy setup-needed job must carry steps');
    assert.ok(legacy.setupNeeded.join(' ').includes('GITHUB_TOKEN'), `legacy steps keep the env-var alternative, were: ${legacy.setupNeeded.join(' | ')}`);
  } finally {
    process.env.GITHUB_TOKEN = savedEnv;
  }
});

{
  const deploySrc = fsSync.readFileSync(path.join(HERE, '../../../src/components/DeployButton.tsx'), 'utf-8');
  await check('R4-F4: the Deploy dialog hint no longer offers the GITHUB_TOKEN dead end', () => {
    assert.ok(!deploySrc.includes('or set GITHUB_TOKEN'), 'hint must not offer setting GITHUB_TOKEN');
    assert.ok(deploySrc.includes('Connect GitHub first (header button)'), 'hint must still point at the header Connect button');
  });
}

// ---------------------------------------------------------------------------
// F3 — deletes are atomic: a failed Firestore delete reports false and
// keeps the file copy, so the record/token stays readable instead of
// resurrecting after a claimed success.
// ---------------------------------------------------------------------------
await check('R4-F3: a failed Firestore delete of a deploy record reports false and keeps record + file copy', async () => {
  resetStores();
  await storeDeployServiceRecord(LEGACY_REC);
  // A stale file copy exists again (as it would after a Firestore outage).
  await writeDeployServicesFile({
    legacy__carol__shop__main: LEGACY_REC,
    carol__shop__main: LEGACY_REC,
  });
  firestoreBehaviour.failDeletes = true;
  const ok = await deleteDeployServiceRecord('carol/shop', 'main', null);
  assert.equal(ok, false, 'a failed Firestore delete must report false, not success');
  const stillThere = await getDeployServiceRecord('carol/shop', 'main', null);
  assert.ok(stillThere, 'the record must still be readable after a failed delete');
  assert.equal(stillThere.serviceId, 'srv-carol');
  const file = await readDeployServicesFile();
  assert.ok('legacy__carol__shop__main' in file, 'the file copy must be kept on a failed delete');
  assert.ok('carol__shop__main' in file, 'the legacy file copy must be kept too');
  // A retry with Firestore back up finishes the delete — no resurrection.
  firestoreBehaviour.failDeletes = false;
  assert.equal(await deleteDeployServiceRecord('carol/shop', 'main', null), true);
  assert.equal(await getDeployServiceRecord('carol/shop', 'main', null), null, 'deleted record must stay deleted');
  assert.deepEqual(await readDeployServicesFile(), {}, 'file copies must be gone after a successful delete');
});

await check('R4-F3: a failed Firestore delete of a GitHub token reports false and the token stays usable', async () => {
  resetStores();
  await writeDeployServicesFile({});
  await storeLegacyGitHubTokenForTests('ghp_test-token-r4', 'pat');
  assert.ok(await readStoredGitHubToken(null), 'token must be stored first');
  firestoreBehaviour.failDeletes = true;
  const ok = await deleteStoredGitHubToken(null);
  assert.equal(ok, false, 'a failed Firestore token delete must report false');
  const stillThere = await readStoredGitHubToken(null);
  assert.ok(stillThere, 'the token must still be readable after a failed delete');
  assert.equal(stillThere.meta.login, 'alice');
  firestoreBehaviour.failDeletes = false;
  assert.equal(await deleteStoredGitHubToken(null), true);
  assert.equal(await readStoredGitHubToken(null), null, 'token must be gone after a successful delete');
});

await check('R4-F3: a file-only token is kept on disk when the Firestore delete fails', async () => {
  resetStores();
  setCloudHandleForTests(null);
  await storeLegacyGitHubTokenForTests('ghp_file-only-r4', 'pat');
  const tokenFile = path.join(TMP_DIR, 'data', 'github-token.enc.json');
  await fs.access(tokenFile);
  setCloudHandleForTests(fakeHandle);
  firestoreBehaviour.failDeletes = true;
  assert.equal(await deleteStoredGitHubToken(null), false, 'delete must report false while Firestore fails');
  await fs.access(tokenFile);
  firestoreBehaviour.failDeletes = false;
  assert.equal(await deleteStoredGitHubToken(null), true);
  await assert.rejects(fs.access(tokenFile), 'file copy must be gone after a successful delete');
  setCloudHandleForTests(fakeHandle);
});

{
  const serverSrc = fsSync.readFileSync(path.join(HERE, '../../../server.ts'), 'utf-8');
  await check('R4-F3: /api/github/disconnect delegates to disconnectGitHubToken and answers 500 when it fails', () => {
    const start = serverSrc.indexOf("app.post('/api/github/disconnect'");
    assert.ok(start >= 0, 'disconnect handler not found');
    const handler = serverSrc.slice(start, serverSrc.indexOf('// ---- One-click deploy', start));
    // R3 L4: the route no longer calls deleteStoredGitHubToken
    // directly (R1 M2 moved the delete one call down, into
    // disconnectGitHubToken) — pin the delegation and the 500 on
    // !result.success instead of the old source literal.
    assert.ok(handler.includes('disconnectGitHubToken('), 'disconnect must delegate to disconnectGitHubToken');
    assert.ok(handler.includes('if (!result.success) return res.status(500)'), 'disconnect must 500 when disconnectGitHubToken reports failure, not claim success');
  });
  await check('R4-F3: disconnectGitHubToken reports failure (not success) when the stored-token delete fails', async () => {
    resetStores();
    await writeDeployServicesFile({});
    await storeLegacyGitHubTokenForTests('ghp_test-token-r4', 'pat');
    assert.ok(await readStoredGitHubToken(null), 'token must be stored first');
    firestoreBehaviour.failDeletes = true;
    const result = await disconnectGitHubToken(OWNER_PAIRING);
    assert.strictEqual(result.success, false, 'disconnect must report failure while the Firestore delete fails');
    assert.ok(
      typeof result.error === 'string' && /Could not delete the stored GitHub token/i.test(result.error),
      `disconnect error must say the delete failed, got ${String(result.error)}`,
    );
    const stillThere = await readStoredGitHubToken(null);
    assert.ok(stillThere, 'the token must still be readable after a failed disconnect');
    assert.equal(stillThere.meta.login, 'alice');
    firestoreBehaviour.failDeletes = false;
    const retried = await disconnectGitHubToken(OWNER_PAIRING);
    assert.strictEqual(retried.success, true, 'disconnect must succeed once the delete works');
    assert.equal(await readStoredGitHubToken(null), null, 'token must be gone after a successful disconnect');
  });
}

// ---------------------------------------------------------------------------
// F5 — the L-R2-12 refusal redirects to /?github=error= on start and
// callback instead of throwing raw 500 JSON.
// ---------------------------------------------------------------------------
await check('R4-F5: the OAuth refusal redirect target is the UI\'s ?github=error= path, same-origin', () => {
  const target = oauthRefusalRedirectTarget(new Error("GitHub OAuth is not configured: set APP_URL (or RENDER_EXTERNAL_URL) to this site's public URL so the OAuth callback URL is fixed instead of trusting the request Host header."));
  assert.ok(target.startsWith('/?github=error='), `refusal must redirect to /?github=error=, was: ${target}`);
  assert.ok(!target.startsWith('//'), 'refusal redirect must be relative, never host-steered');
  assert.ok(target.includes('GitHub%20OAuth%20is%20not%20configured'), `refusal must carry the reason, was: ${target}`);
  assert.equal(oauthRefusalRedirectTarget(new Error('boom')), '/?github=error=boom');
});

{
  const serverSrc = fsSync.readFileSync(path.join(HERE, '../../../server.ts'), 'utf-8');
  await check('R4-F5: /oauth/start resolves the callback URL BEFORE minting state, and redirects on refusal', () => {
    const start = serverSrc.indexOf("app.get('/api/github/oauth/start'");
    const end = serverSrc.indexOf("app.get('/api/github/oauth/callback'", start);
    assert.ok(start >= 0 && end > start, 'oauth/start handler not found');
    const handler = serverSrc.slice(start, end);
    assert.ok(handler.indexOf('getOAuthCallbackUrl') < handler.indexOf('newOAuthState'), 'callback URL must be resolved before state is minted');
    assert.ok(handler.includes('oauthRefusalRedirectTarget(err)'), 'a refused start must redirect via oauthRefusalRedirectTarget');
    assert.ok(!handler.includes('res.status(500)'), 'a refused start must not answer 500 JSON');
  });
  await check('R4-F5: /oauth/callback wraps the origin computation and redirects on refusal', () => {
    const start = serverSrc.indexOf("app.get('/api/github/oauth/callback'");
    const end = serverSrc.indexOf("app.post('/api/github/connect-pat'", start);
    assert.ok(start >= 0 && end > start, 'oauth/callback handler not found');
    const handler = serverSrc.slice(start, end);
    const tryAt = handler.indexOf('try {');
    const urlAt = handler.indexOf('getOAuthCallbackUrl');
    assert.ok(tryAt >= 0 && tryAt < urlAt, 'the callback URL computation must sit inside a try');
    assert.ok(handler.includes('oauthRefusalRedirectTarget(err)'), 'a refused callback must redirect via oauthRefusalRedirectTarget');
  });
  await check('R4-F5: getOAuthCallbackUrl still refuses a remote Host with no APP_URL / RENDER_EXTERNAL_URL', () => {
    assert.throws(() => getOAuthCallbackUrl('', 'example.com'), /GitHub OAuth is not configured/);
  });
}

// ---------------------------------------------------------------------------
// F6 — localhost check is an exact bare-host match now.
// ---------------------------------------------------------------------------
await check('R4-F6: localhost.evil.com and 127.0.0.1.evil.com no longer count as local', () => {
  assert.throws(() => getOAuthCallbackUrl('', 'localhost.evil.com'), /GitHub OAuth is not configured/);
  assert.throws(() => getOAuthCallbackUrl('', '127.0.0.1.evil.com'), /GitHub OAuth is not configured/);
  assert.throws(() => getOAuthCallbackUrl('', 'localhost.'), /GitHub OAuth is not configured/);
  assert.equal(getOAuthCallbackUrl('', 'localhost:3000'), 'http://localhost:3000/api/github/oauth/callback');
  assert.equal(getOAuthCallbackUrl('', '127.0.0.1:4000'), 'http://127.0.0.1:4000/api/github/oauth/callback');
  assert.equal(getOAuthCallbackUrl('', 'LOCALHOST'), 'http://LOCALHOST/api/github/oauth/callback');
});

// ---------------------------------------------------------------------------
// F7 — transient 'unknown' in re-attach: retry once, then refuse to
// create a duplicate (throw) instead of treating it as a miss.
// ---------------------------------------------------------------------------
await check('R4-F7: one transient GET failure is retried and then re-attaches', async () => {
  resetStores();
  behaviour.serviceList = [{ id: 'srv-x', name: 'alice-my-shop', type: 'static_site' }];
  behaviour.serviceById.set('srv-x', {
    id: 'srv-x',
    name: 'alice-my-shop',
    repo: 'https://github.com/alice/my-shop',
    branch: 'main',
  });
  behaviour.serviceGetFailures = 1; // first GET 500s, the retry succeeds
  const found = await findRenderServiceByName(
    'k',
    'alice-my-shop',
    { repoUrl: 'https://github.com/alice/my-shop', branch: 'main' },
    globalThis.fetch,
  );
  assert.equal(found?.id, 'srv-x', 'a candidate verified on retry must re-attach');
  assert.equal(behaviour.serviceGetFailures, 0, 'the retry must have been spent');
});

await check('R4-F7: a persistently unverifiable candidate THROWS instead of creating a duplicate', async () => {
  resetStores();
  behaviour.serviceList = [{ id: 'srv-x', name: 'alice-my-shop', type: 'static_site' }];
  behaviour.serviceById.set('srv-x', {
    id: 'srv-x',
    name: 'alice-my-shop',
    repo: 'https://github.com/alice/my-shop',
    branch: 'main',
  });
  behaviour.serviceGetFailures = 99; // every GET 500s
  const createsBefore = createdServiceNames.length;
  await assert.rejects(
    findRenderServiceByName(
      'k',
      'alice-my-shop',
      { repoUrl: 'https://github.com/alice/my-shop', branch: 'main' },
      globalThis.fetch,
    ),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(/refusing to create a possible duplicate/i.test(msg), `throw must refuse the duplicate, was: ${msg}`);
      assert.ok(/Try Deploy again/.test(msg), 'throw must tell the user to retry');
      return true;
    },
  );
  assert.equal(createdServiceNames.length, createsBefore, 'no service must have been created on the unverifiable path');
  // And the plain tri-state still holds: a 404 ('missing') is a miss.
  behaviour.serviceGetFailures = 0;
  const missing = await checkRenderService('k', 'srv-gone', globalThis.fetch);
  assert.equal(missing.state, 'missing');
});

await check('R4-F7: a full deploy whose re-attach cannot be verified ends in error, not a duplicate service', async () => {
  resetStores();
  behaviour.serviceList = [{ id: 'srv-x', name: 'alice-my-shop', type: 'static_site' }];
  behaviour.serviceById.set('srv-x', {
    id: 'srv-x',
    name: 'alice-my-shop',
    repo: 'https://github.com/alice/my-shop',
    branch: 'main',
  });
  behaviour.serviceGetFailures = 99;
  const createsBefore = createdServiceNames.length;
  // The push itself succeeds under the owner env token (stubbed GitHub);
  // the deploy then hits the unverifiable re-attach and must fail loudly.
  const job = await startDeploy({ sessionId: 'session_test', repo: 'alice/my-shop', pairingId: OWNER_PAIRING });
  const stage = await waitForTerminal(job.id);
  assert.equal(stage, 'error', `unverifiable re-attach must end in error, was ${stage}`);
  const done = getDeployJob(job.id);
  assert.ok(done?.error && /refusing to create a possible duplicate/i.test(done.error), `error must explain the refusal, was: ${done?.error || ''}`);
  assert.equal(createdServiceNames.length, createsBefore, 'no duplicate service must have been created');
});

// ---------------------------------------------------------------------------
// S10-M1 — a Render list failure is NOT "no service exists": it throws
// instead of returning null, so a deploy ends in error ("try again")
// rather than creating a duplicate service or 409ing on the same name.
// ---------------------------------------------------------------------------
await check('S10-M1: a failing service list makes findRenderServiceByName THROW instead of returning null', async () => {
  resetStores();
  behaviour.serviceListFailures = 1; // the list call 500s once
  await assert.rejects(
    findRenderServiceByName(
      'k',
      'alice-my-shop',
      { repoUrl: 'https://github.com/alice/my-shop', branch: 'main' },
      globalThis.fetch,
    ),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(/refusing to create a possible duplicate/i.test(msg), `throw must refuse the duplicate, was: ${msg}`);
      assert.ok(/Try Deploy again/.test(msg), 'throw must tell the user to retry');
      return true;
    },
  );
  assert.equal(behaviour.serviceListFailures, 0, 'the failing list call must have been attempted');
});

await check('S10-M1: a full deploy whose service list fails ends in error, not a duplicate service', async () => {
  resetStores();
  behaviour.serviceList = [{ id: 'srv-x', name: 'alice-my-shop', type: 'static_site', repo: 'https://github.com/alice/my-shop', branch: 'main' }];
  behaviour.serviceListFailures = 99; // every list call 500s
  const createsBefore = createdServiceNames.length;
  // The push itself succeeds under the owner env token (stubbed GitHub);
  // the deploy then hits the failing list and must fail loudly.
  const job = await startDeploy({ sessionId: 'session_test', repo: 'alice/my-shop', pairingId: OWNER_PAIRING });
  const stage = await waitForTerminal(job.id);
  assert.equal(stage, 'error', `failed list must end in error, was ${stage}`);
  const done = getDeployJob(job.id);
  assert.ok(done?.error && /refusing to create a possible duplicate/i.test(done.error), `error must explain the refusal, was: ${done?.error || ''}`);
  assert.equal(createdServiceNames.length, createsBefore, 'no duplicate service must have been created');
});

// ---------------------------------------------------------------------------
// F8 — an exact owner-qualified match wins over a bare-name suffix match.
// ---------------------------------------------------------------------------
await check('R4-F8: an exact owner-qualified match wins even when another owner\'s record sorts first', async () => {
  resetStores();
  await writeDeployServicesFile({});
  // Insert bob FIRST so a first-match scan would return him.
  fakeDb.store.set('nexus_users/test-uid/deployServices/legacy__bob__my_shop__main', recordFor('bob/my-shop', 'srv-bob'));
  fakeDb.store.set('nexus_users/test-uid/deployServices/legacy__alice__my_shop__main', recordFor('alice/my-shop', 'srv-alice'));
  const alice = await findDeployServiceRecordForRepo('alice/my-shop', null);
  assert.ok(alice, 'alice/my-shop must be found');
  assert.equal(alice.serviceId, 'srv-alice', 'the exact owner-qualified record must win over the first suffix match');
  const bob = await findDeployServiceRecordForRepo('bob/my-shop', null);
  assert.equal(bob?.serviceId, 'srv-bob');
  const cased = await findDeployServiceRecordForRepo('ALICE/MY-SHOP', null);
  assert.equal(cased?.serviceId, 'srv-alice', 'the exact match is case-insensitive');
  // R1 L7: a BARE query with two qualified matches is ambiguous and
  // returns null (never first-match) — a first-match could show
  // another owner's service as "hook configured". Only the caller
  // passing the full owner/repo can disambiguate it. (R3 L3: the old
  // check expected first-match srv-bob, documenting pre-L7 behaviour
  // instead of the shipped rule.)
  const bare = await findDeployServiceRecordForRepo('my-shop', null);
  assert.strictEqual(bare, null, 'a bare query with two qualified matches is ambiguous and must return null (R1 L7)');
});

await check('R4-F8: an exact match in the file beats a suffix match in Firestore', async () => {
  resetStores();
  await writeDeployServicesFile({
    legacy____my_shop__main: recordFor('my-shop', 'srv-bare'),
  });
  fakeDb.store.set('nexus_users/test-uid/deployServices/legacy__bob__my_shop__main', recordFor('bob/my-shop', 'srv-bob'));
  const found = await findDeployServiceRecordForRepo('my-shop', null);
  assert.ok(found, 'my-shop must be found');
  assert.equal(found.serviceId, 'srv-bare', 'the exact bare record in the file must beat the Firestore suffix match');
});

// ---------------------------------------------------------------------------
// F9 — resumeJobPoll mirrors the tick on any non-OK status (source audit,
// same pattern as the L-R2-4 checks).
// ---------------------------------------------------------------------------
{
  const deploySrc = fsSync.readFileSync(path.join(HERE, '../../../src/components/DeployButton.tsx'), 'utf-8');
  await check('R4-F9: resumeJobPoll clears the stale job and explains on any non-OK status, not just 404', () => {
    const start = deploySrc.indexOf('const resumeJobPoll');
    const end = deploySrc.indexOf('const deploy = async', start);
    assert.ok(start >= 0 && end > start, 'resumeJobPoll not found');
    const fn = deploySrc.slice(start, end);
    assert.ok(!fn.includes('if (!r.ok) return;'), 'resumeJobPoll must not silently return on a non-OK status');
    assert.ok(fn.includes('Deploy status could not be read'), 'resumeJobPoll must explain the unreadable status');
    assert.ok(fn.includes('setJob(null)'), 'resumeJobPoll must clear the stale job so Deploy re-enables');
  });
}

// ---------------------------------------------------------------------------
// F10 — sanitisation collisions: repos that differ only by cleaned-away
// characters get distinct Render names; clean repos keep their old name.
// ---------------------------------------------------------------------------
await check('R4-F10: my_shop, my-shop and my.shop no longer collapse onto one Render name', () => {
  const dash = deriveRenderServiceNames('alice', 'my-shop', 'main');
  const under = deriveRenderServiceNames('alice', 'my_shop', 'main');
  const dot = deriveRenderServiceNames('alice', 'my.shop', 'main');
  assert.equal(dash.name, 'alice-my-shop', 'an already-clean repo keeps its exact old name');
  assert.notEqual(under.name, dash.name, 'my_shop must not collide with my-shop');
  assert.notEqual(dot.name, dash.name, 'my.shop must not collide with my-shop');
  assert.notEqual(under.name, dot.name, 'my_shop and my.shop must differ from each other');
  assert.ok(under.name.startsWith('alice-my-shop-'), `my_shop name must keep the cleaned base plus a hash, was: ${under.name}`);
  // The old unsuffixed name stays a re-attach candidate, so services
  // created before this change still re-attach.
  assert.ok(under.candidates.includes('alice-my-shop'), 'candidates must include the pre-hash qualified name');
  assert.ok(under.candidates.includes('my-shop'), 'candidates must include the legacy repo-only name');
  assert.equal(under.legacyName, 'my-shop', 'the legacy name derivation is unchanged');
  // Case variants of ONE repo still derive the same name (R3-L2).
  assert.equal(
    deriveRenderServiceNames('Alice', 'My_Shop', 'main').name,
    deriveRenderServiceNames('alice', 'my_shop', 'main').name,
    'case variants of one repo must hash alike',
  );
});

await check('R4-F10: very long names are capped at 64 chars and stay distinct', () => {
  const a = deriveRenderServiceNames('a'.repeat(40), 'b'.repeat(40), 'main');
  const b = deriveRenderServiceNames('a'.repeat(40), 'c'.repeat(40), 'main');
  assert.ok(a.name.length <= 64, `derived name must be capped, was ${String(a.name.length)} chars`);
  assert.notEqual(a.name, b.name, 'two different long repos must not collide after capping');
  // The full untruncated qualified name stays a re-attach candidate, so
  // a service created before the cap still re-attaches.
  assert.ok(a.candidates.includes(`${'a'.repeat(40)}-${'b'.repeat(40)}`), 'candidates must include the pre-cap qualified name');
  assert.ok(a.candidates.includes('b'.repeat(40)), 'candidates must include the legacy repo-only name');
});

{
  const renderSrc = fsSync.readFileSync(path.join(HERE, '../../../server/agent/renderApi.ts'), 'utf-8');
  await check('R4-F10: the 409 message still names the derived service', () => {
    assert.ok(renderSrc.includes('A Render service named "${opts.name}" already exists'), '409 must surface the derived service name');
  });
}

// ---------------------------------------------------------------------------
// Regression — legacy-name re-attach still works (via candidates), and
// the no-loop file fallback still re-stores exactly once.
// ---------------------------------------------------------------------------
await check('Regression: a pre-owner-qualification legacy service still re-attaches via the candidates list', async () => {
  resetStores();
  const { candidates } = deriveRenderServiceNames('alice', 'my_shop', 'main');
  assert.ok(candidates.includes('my-shop'), 'candidates must include the legacy repo-only name');
  behaviour.serviceList = [{ id: 'srv-legacy', name: 'my-shop', type: 'static_site' }];
  behaviour.serviceById.set('srv-legacy', {
    id: 'srv-legacy',
    name: 'my-shop',
    repo: 'https://github.com/alice/my_shop',
    branch: 'main',
  });
  const found = await findRenderServiceByName(
    'k',
    candidates,
    { repoUrl: 'https://github.com/alice/my_shop', branch: 'main' },
    globalThis.fetch,
  );
  assert.equal(found?.id, 'srv-legacy', 'the legacy repo-only service must re-attach for the underscored repo');
});

await check('Regression (no-loop fallback, M-R2-2 intact): a genuine file-only record is re-stored exactly once', async () => {
  resetStores();
  const key = deployServiceDocKey('erin/solo', 'main', null);
  await writeDeployServicesFile({
    [key]: recordFor('erin/solo', 'srv-file-only'),
  });
  const setsBefore = firestoreSetLog.filter((p) => p.endsWith(key)).length;
  const first = await getDeployServiceRecord('erin/solo', 'main', null);
  assert.ok(first, 'file-only record must be found');
  assert.equal(first.serviceId, 'srv-file-only');
  const setsAfterFirst = firestoreSetLog.filter((p) => p.endsWith(key)).length;
  assert.equal(setsAfterFirst - setsBefore, 1, 'restore must write to Firestore exactly once');
  const second = await getDeployServiceRecord('erin/solo', 'main', null);
  assert.ok(second);
  assert.equal(second.serviceId, 'srv-file-only');
  assert.equal(firestoreSetLog.filter((p) => p.endsWith(key)).length, setsAfterFirst, 'the second read must come from Firestore, not write again');
});

setDeployServicesCloudHandleForTests(null);
setCloudHandleForTests(null);

if (failures.length > 0) {
  console.error(`\ntest-r4-deploy-chain: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
}
console.log(`test-r4-deploy-chain: ${String(checks)}/${String(checks)} checks passed`);
