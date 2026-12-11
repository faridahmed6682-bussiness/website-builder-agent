// Agent GitHub tools + deploy_site pairing isolation (C4, 2026-12-02):
// agent GitHub actions used to resolve their token with NO pairing id,
// so every agent push/deploy/issue ran as the owner's legacy token and a
// second user's connected token was ignored (Feature B isolation broken
// for all agent-driven GitHub work). The pairing id now flows from the
// chat request's nexus_pair_id cookie into the turn's execCtx and from
// there into every agent GitHub tool + deploy_site.
//
// Run: npx tsx server/agent/__tests__/test-agent-github-pairing.ts
// Exit 0 on pass, non-zero on failure.
//
// No live GitHub needed: Octokit runs against a stubbed fetch (a
// different login/repo list per test token, matched on the Authorization
// header), and tokens are stored in a temp cwd's data/ dir (chdir BEFORE
// importing — githubAuth/deployService resolve data paths at load).

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const TEST_SERVER_TOKEN = 'test-server-token-for-agent-pairing';
const TEST_TOKEN_LEGACY = 'gho_test-agentpair-legacy';
const TEST_TOKEN_A = 'gho_test-agentpair-aaa';
const TEST_TOKEN_B = 'gho_test-agentpair-bbb';
const PAIRING_A = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);
const PAIRING_UNKNOWN = 'cc'.repeat(16);
const PAIRING_OWNER = 'dd'.repeat(16);

process.env.SERVER_AUTH_TOKEN = TEST_SERVER_TOKEN;
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';

const ORIGINAL_CWD = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-agent-pairing-'));
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_test'), { recursive: true });
await fs.writeFile(
  path.join(TMP_DIR, 'projects', 'session_test', 'index.html'),
  '<!DOCTYPE html><html><head><title>Pairing Test Site</title></head><body>hello</body></html>',
  'utf-8',
);
process.chdir(TMP_DIR);

// ---------------------------------------------------------------------------
// fetch stub for Octokit. The repo list / issue auth recorded per token, so
// a crossed token is caught by the data, not just the token text.
// ---------------------------------------------------------------------------
const TOKEN_LOGINS = new Map<string, string>([
  [TEST_TOKEN_LEGACY, 'legacy-user'],
  [TEST_TOKEN_A, 'user-a'],
  [TEST_TOKEN_B, 'user-b'],
]);

const TOKEN_REPOS = new Map<string, Array<{ full_name: string }>>([
  [TEST_TOKEN_LEGACY, [{ full_name: 'legacy-user/repo-legacy' }]],
  [TEST_TOKEN_A, [{ full_name: 'user-a/repo-a' }]],
  [TEST_TOKEN_B, [{ full_name: 'user-b/repo-b' }]],
]);

let lastIssuesAuth = '';

function authorizationHeader(input: unknown, init?: RequestInit): string {
  if (input instanceof Request) return input.headers.get('authorization') || '';
  const headers = init?.headers;
  if (!headers) return '';
  if (headers instanceof Headers) return headers.get('authorization') || '';
  if (Array.isArray(headers)) {
    for (const [name, value] of headers) {
      if (name.toLowerCase() === 'authorization') return value;
    }
    return '';
  }
  if (typeof headers === 'object') {
    const rec = headers as Record<string, unknown>;
    const lower = typeof rec.authorization === 'string' ? rec.authorization : '';
    const upper = typeof rec.Authorization === 'string' ? rec.Authorization : '';
    return lower || upper;
  }
  return '';
}

function tokenFromAuth(auth: string): string | undefined {
  for (const token of TOKEN_LOGINS.keys()) {
    if (auth.includes(token)) return token;
  }
  return undefined;
}

const realFetch = globalThis.fetch;
globalThis.fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (input instanceof Request ? input.method : init?.method || 'GET').toUpperCase();
  const auth = authorizationHeader(input, init);
  const token = tokenFromAuth(auth);
  if (url === 'https://api.github.com/user') {
    const login = token ? TOKEN_LOGINS.get(token) : undefined;
    if (login) {
      return Promise.resolve(new Response(JSON.stringify({ login }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.resolve(new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url.startsWith('https://api.github.com/user/repos')) {
    const repos = token ? TOKEN_REPOS.get(token) || [] : [];
    return Promise.resolve(new Response(JSON.stringify(repos), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (method === 'POST' && /\/repos\/[^/]+\/[^/]+\/issues$/.test(url)) {
    lastIssuesAuth = auth;
    if (!token) {
      return Promise.resolve(new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.resolve(new Response(JSON.stringify({ number: 7, html_url: `${url}/7` }), { status: 201, headers: { 'Content-Type': 'application/json' } }));
  }
  // Any other GitHub call (e.g. the deploy push flow): auth passed, the
  // API refuses — the job must fail with the API error, never with
  // "GitHub is not connected".
  return Promise.resolve(new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401, headers: { 'Content-Type': 'application/json' } }));
};

const { storeGitHubToken, storeLegacyGitHubTokenForTests, setCloudHandleForTests } = await import('../githubAuth.ts');
// C1b: the legacy token is owner-pairing-only. Isolated registry in
// the temp cwd: PAIRING_OWNER registers first (claims ownership).
const { registerPairing, setPairingRegistryFileForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');
setPairingRegistryFileForTests(path.join(TMP_DIR, 'data', 'pairings.json'));
setPairingRegistryMirrorForTests(null);
registerPairing(PAIRING_OWNER);
registerPairing(PAIRING_A);
registerPairing(PAIRING_B);
const { executeNexusTool } = await import('../nexusTools.ts');
const { getDeployJob } = await import('../deployService.ts');
const { claimSession } = await import('../sessionOwnership.ts');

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

type ToolResult = { success?: boolean; error?: string; message?: string };

async function waitForJobError(jobId: string, timeoutMs = 30000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = getDeployJob(jobId);
    if (job && (job.stage === 'error' || job.stage === 'live' || job.stage === 'triggered' || job.stage === 'setup-needed')) {
      return job.error || job.message || '';
    }
    if (Date.now() > deadline) throw new Error(`deploy job ${jobId} did not reach a terminal stage within ${String(timeoutMs)}ms`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

try {
  // Local-only token storage in the temp cwd's data/ dir.
  setCloudHandleForTests(null);
  const metaLegacy = await storeLegacyGitHubTokenForTests(TEST_TOKEN_LEGACY, 'oauth');
  assert.strictEqual(metaLegacy.login, 'legacy-user');
  const metaA = await storeGitHubToken(TEST_TOKEN_A, 'oauth', PAIRING_A);
  assert.strictEqual(metaA.login, 'user-a');
  const metaB = await storeGitHubToken(TEST_TOKEN_B, 'pat', PAIRING_B);
  assert.strictEqual(metaB.login, 'user-b');

  await check('github_repos under pairing B lists only B repos (never A or legacy)', async () => {
    const r = (await executeNexusTool('github_repos', {}, { pairingId: PAIRING_B })) as ToolResult;
    assert.ok(!r.error, `expected success, got ${JSON.stringify(r)}`);
    assert.ok((r.message || '').includes('user-b/repo-b'), `B repos must list, got: ${r.message || ''}`);
    assert.ok(!(r.message || '').includes('user-a'), `A repos must not leak into B, got: ${r.message || ''}`);
    assert.ok(!(r.message || '').includes('legacy-user'), `legacy repos must not leak into B, got: ${r.message || ''}`);
  });

  await check('github_repos under pairing A lists only A repos', async () => {
    const r = (await executeNexusTool('github_repos', {}, { pairingId: PAIRING_A })) as ToolResult;
    assert.ok(!r.error, `expected success, got ${JSON.stringify(r)}`);
    assert.ok((r.message || '').includes('user-a/repo-a'), `A repos must list, got: ${r.message || ''}`);
    assert.ok(!(r.message || '').includes('user-b'), `B repos must not leak into A, got: ${r.message || ''}`);
  });

  await check('github_repos with no pairing gets NO legacy token (C1b); owner pairing does', async () => {
    const anon = (await executeNexusTool('github_repos', {})) as ToolResult;
    assert.ok(
      (anon.error || '').includes('GitHub is not connected'),
      `no-pairing caller must be refused, got: ${JSON.stringify(anon)}`,
    );
    assert.ok(!(anon.message || '').includes('legacy-user'), 'legacy repos must not leak to a no-pairing caller');
    const r = (await executeNexusTool('github_repos', {}, { pairingId: PAIRING_OWNER })) as ToolResult;
    assert.ok(!r.error, `expected success, got ${JSON.stringify(r)}`);
    assert.ok((r.message || '').includes('legacy-user/repo-legacy'), `legacy repos must list for the owner, got: ${r.message || ''}`);
    assert.ok(!(r.message || '').includes('user-a'), `A repos must not leak into legacy, got: ${r.message || ''}`);
  });

  await check('github_create_issue under pairing B authenticates with B token', async () => {
    lastIssuesAuth = '';
    const r = (await executeNexusTool(
      'github_create_issue',
      { owner: 'user-b', repo: 'repo-b', title: 'hello from B' },
      { pairingId: PAIRING_B },
    )) as ToolResult;
    assert.ok(!r.error, `expected success, got ${JSON.stringify(r)}`);
    assert.ok((r.message || '').includes('#7'), `issue must be created, got: ${r.message || ''}`);
    assert.ok(lastIssuesAuth.includes(TEST_TOKEN_B), 'issue POST must carry B token');
    assert.ok(!lastIssuesAuth.includes(TEST_TOKEN_A), 'issue POST must not carry A token');
  });

  // R2-P2-S10-M1: deploy_site's effective session must be caller-owned.
  // session_test has stored data and no claim record (legacy-owned), so
  // an unknown pairing is refused before any job/token work.
  await check('deploy_site under an unknown pairing is refused (session not caller-owned)', async () => {
    const r = (await executeNexusTool(
      'deploy_site',
      { repo: 'user-c/repo-c', sessionId: 'session_test' },
      { pairingId: PAIRING_UNKNOWN },
    )) as ToolResult;
    assert.ok(!r.success, `deploy_site must not start a job, got ${JSON.stringify(r)}`);
    assert.ok((r.error || '').includes('Access denied'), `unknown pairing must be refused at the ownership gate, got: ${JSON.stringify(r)}`);
  });

  await check('deploy_site under pairing B gets past token resolution (fails on the API, not on auth)', async () => {
    // B deploys B's OWN session (claimed before its project data exists).
    assert.ok(claimSession('session_b', PAIRING_B), 'B must claim its session');
    await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_b'), { recursive: true });
    await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_b', 'index.html'), '<html><body>B</body></html>', 'utf-8');
    const r = (await executeNexusTool(
      'deploy_site',
      { repo: 'user-b/repo-b', sessionId: 'session_b' },
      { pairingId: PAIRING_B },
    )) as ToolResult;
    assert.ok(r.success, `deploy_site must start the job, got ${JSON.stringify(r)}`);
    const m = /job (deploy_[A-Za-z0-9_]+)/.exec(r.message || '');
    assert.ok(m, `job id must be in the message, got: ${r.message || ''}`);
    const err = await waitForJobError(m[1]);
    assert.ok(!err.includes('GitHub is not connected'), `B has a token — the job must not fail at token resolution, got: ${err}`);
  });
} finally {
  globalThis.fetch = realFetch;
  setCloudHandleForTests(null);
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`agent-github-pairing: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`agent-github-pairing: all ${String(checks)} checks passed`);
