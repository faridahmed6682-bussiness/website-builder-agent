// Private-clone fix regression test (live incidents 2026-12-10 ~21:48):
// repo-work on faridahmed6682-bussiness/shaadi-mubarak failed at
// github_import with `fatal: could not read Username for
// 'https://github.com'`. The first diagnosis (private repo, no token)
// was WRONG / incomplete: a SECOND repo, N-Final — PUBLIC (anonymous
// API: "private":false, "visibility":"public") — failed with the
// IDENTICAL error, while a bare anonymous clone of it from this VM
// succeeds. A public repo never prompts when the request carries NO
// credential, so the server's clone must have been sending a BAD
// credential (GitHub 401s a bad credential even for a public repo; git
// then prompts for a username). Suspects: a dead env token reached via
// a null/malformed pairing (legacy fallback), or a dead stored token.
// The fix: (1) retry the clone down the credential chain — stored
// token → minted GitHub App installation token → bare; (2) refuse a
// dead env token (401/403 on validation) at the source in
// getGitHubTokenWithError instead of returning it.
//
// Run: npx tsx server/agent/__tests__/test-github-import-private-clone.ts
// Exit 0 on pass, non-zero on failure. No live services needed: git is
// faked on PATH (clone materialises a fixture tree and records the auth
// env it was given), the browser worker is a local HTTP server on
// 127.0.0.1 serving the installations + mint endpoints, GitHub API
// calls are stubbed via global fetch, all state lives in a temp cwd's
// data/ dir (chdir BEFORE importing — the agent modules resolve data
// paths at load), Firestore is absent.
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const PAIRING_X = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'; // valid 32-hex pairing id (PAIRING_ID_RE), so a stored token lands in this pairing's own file, not the legacy file
const REPO_URL = 'faridahmed6682-bussiness/shaadi-mubarak';
const OWNER = 'faridahmed6682-bussiness';
const INSTALLATION_ID = 184892800;
const MINTED_TOKEN = 'ghs_testmintedtoken1234567890abcdef';
const MINTED_B64 = Buffer.from(`x-access-token:${MINTED_TOKEN}`).toString('base64');
const DEAD_TOKEN = 'ghp_deadstoredtoken0000000000000000000000';
const DEAD_B64 = Buffer.from(`x-access-token:${DEAD_TOKEN}`).toString('base64');
const WORKER_KEY = 'test-worker-key';

process.env.SERVER_AUTH_TOKEN = 'test-server-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
delete process.env.GITHUB_APP_INSTALLATION_ID;
process.env.NODE_ENV = 'test';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-priv-clone-'));
const checkpointsDir = path.join(tmpRoot, 'data', 'turn-checkpoints');
fs.mkdirSync(path.join(tmpRoot, 'projects'), { recursive: true });
fs.mkdirSync(checkpointsDir, { recursive: true });
process.env.NEXUS_TURN_CHECKPOINTS_DIR = checkpointsDir;
process.chdir(tmpRoot);

// --- Stub browser worker -------------------------------------------------
// Serves GET /api/github/installations + POST /api/github/installation-token
// on 127.0.0.1. `workerMode` switches the behaviour per check:
//   'ok'               — one installation matching the repo owner; mint OK
//   'single-other'     — exactly one installation, unrelated login;
//                         resolution must REFUSE it (audit finding 3:
//                         a known login that mismatches is someone
//                         else's installation, never a fallback)
//   'no-installations' — empty installations list (mint never reached)
//   'mint-503'         — installation matches, mint endpoint 503s
type WorkerMode = 'ok' | 'single-other' | 'no-installations' | 'mint-503';
let workerMode: WorkerMode = 'ok';
const workerRequests: Array<{ method: string; path: string; apiKey: string; body: string }> = [];
let mintCalls = 0;
let lastMintInstallationId: unknown = null;

const workerServer = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf-8');
    workerRequests.push({
      method: req.method || '',
      path: req.url || '',
      apiKey: String(req.headers['x-api-key'] || ''),
      body,
    });
    const send = (status: number, payload: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.url === '/api/github/installations' && req.method === 'GET') {
      if (workerMode === 'no-installations') {
        return send(200, { ok: true, installations: [], recentEvents: [], configured: true });
      }
      if (workerMode === 'single-other') {
        return send(200, {
          ok: true,
          installations: [{ installationId: 999001, account: { id: 7, login: 'someone-else', type: 'User' }, repositories: [], status: 'active' }],
          recentEvents: [],
          configured: true,
        });
      }
      return send(200, {
        ok: true,
        installations: [{
          installationId: INSTALLATION_ID,
          account: { id: 1, login: OWNER, type: 'User' },
          repositories: [`${OWNER}/shaadi-mubarak`],
          status: 'active',
        }],
        recentEvents: [],
        configured: true,
      });
    }
    if (req.url === '/api/github/installation-token' && req.method === 'POST') {
      mintCalls++;
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(body) as Record<string, unknown>; } catch { /* malformed body: fall through */ }
      lastMintInstallationId = parsed.installationId;
      if (workerMode === 'mint-503') {
        return send(503, { ok: false, error: 'GitHub App not configured: set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY' });
      }
      return send(200, { ok: true, token: MINTED_TOKEN, expiresAt: '2026-12-10T22:48:00Z', installationId: parsed.installationId });
    }
    return send(404, { ok: false, error: 'not found' });
  });
});
await new Promise<void>((resolve) => workerServer.listen(0, '127.0.0.1', resolve));
const workerPort = (workerServer.address() as { port: number }).port;
const WORKER_URL = `http://127.0.0.1:${String(workerPort)}`;

// --- Fake `git` on PATH ----------------------------------------------------
// `git clone --depth 1 <url> <dest>` materialises a fixture tree and
// records the auth env it was given (git-env.txt) so the test can prove
// the minted token reached git as an extraheader. Every clone attempt
// also appends its VALUE0 to git-attempts.log, so the test can prove
// the retry chain (credential attempt, then bare attempt). A non-empty
// header is remembered in git-last-header.txt so the echo failure mode
// can leak a PREVIOUS attempt's credential into a later attempt's
// error — the scrub backstop must still remove it. Control files in
// tmpRoot switch failure modes:
//   git-fail-auth       — fail like the live incident (username prompt)
//   git-fail-auth-echo  — fail with an auth error that ECHOES the last
//                         Authorization header value (leak-path probe)
//   git-fail-authed-only — fail with "Authentication failed" ONLY when
//                         a credential was sent; a bare clone succeeds
//                         (dead-credential + public repo)
//   git-fail-dead-only  — fail with "Authentication failed" ONLY when
//                         the header carries the DEAD stored token; a
//                         minted-token clone succeeds (audit 8a:
//                         stored-dead → mint OK → minted clone wins)
//   git-fail-network    — fail with a NON-auth error (unresolvable
//                         host, echoing the clone URL in $4); must
//                         never be retried (audit 8b)
//   git-fail-non-auth-raw-echo — fail with a NON-auth error that ECHOES
//                         the last Authorization header DECODED
//                         (raw `x-access-token:<token>`), so the scrub
//                         backstop must remove the RAW token, not only
//                         its base64 form (audit 8c)
//   git-fail-notfound-authed-only — fail with GitHub's valid-
//                         credential-no-access shape (`remote:
//                         Repository not found.` / `fatal: repository
//                         '...' not found`) ONLY when a credential was
//                         sent; a bare clone succeeds (audit 1: the
//                         404 shape is an auth failure too)
const fakeBin = path.join(tmpRoot, 'bin');
fs.mkdirSync(fakeBin, { recursive: true });
fs.writeFileSync(
  path.join(fakeBin, 'git'),
  [
    '#!/bin/sh',
    'if [ "$1" = "clone" ]; then',
    '  dest="$5"',
    `  printf 'COUNT=%s\\nKEY0=%s\\nVALUE0=%s\\n' "$GIT_CONFIG_COUNT" "$GIT_CONFIG_KEY_0" "$GIT_CONFIG_VALUE_0" > "${tmpRoot}/git-env.txt"`,
    `  printf 'VALUE0=%s\\n' "$GIT_CONFIG_VALUE_0" >> "${tmpRoot}/git-attempts.log"`,
    `  if [ -n "$GIT_CONFIG_VALUE_0" ]; then printf '%s' "$GIT_CONFIG_VALUE_0" > "${tmpRoot}/git-last-header.txt"; fi`,
    `  if [ -f "${tmpRoot}/git-fail-auth" ]; then`,
    `    echo "fatal: could not read Username for 'https://github.com': No such device or address" >&2`,
    '    exit 128',
    '  fi',
    `  if [ -f "${tmpRoot}/git-fail-auth-echo" ]; then`,
    `    echo "fatal: Authentication failed for 'https://github.com/${OWNER}/shaadi-mubarak.git' (header was $(cat "${tmpRoot}/git-last-header.txt" 2>/dev/null))" >&2`,
    '    exit 128',
    '  fi',
    `  if [ -f "${tmpRoot}/git-fail-authed-only" ]; then`,
    `    if [ -n "$GIT_CONFIG_VALUE_0" ]; then`,
    `      echo "fatal: Authentication failed for 'https://github.com/${OWNER}/shaadi-mubarak.git'" >&2`,
    '      exit 128',
    '    fi',
    '  fi',
    `  if [ -f "${tmpRoot}/git-fail-dead-only" ]; then`,
    `    if [ "$GIT_CONFIG_VALUE_0" = "Authorization: Basic ${DEAD_B64}" ]; then`,
    `      echo "fatal: Authentication failed for 'https://github.com/${OWNER}/shaadi-mubarak.git'" >&2`,
    '      exit 128',
    '    fi',
    '  fi',
    `  if [ -f "${tmpRoot}/git-fail-network" ]; then`,
    `    echo "fatal: unable to access '$4': Could not resolve host: github.com" >&2`,
    '    exit 128',
    '  fi',
    `  if [ -f "${tmpRoot}/git-fail-non-auth-raw-echo" ]; then`,
    `    hdr=$(cat "${tmpRoot}/git-last-header.txt" 2>/dev/null)`,
    `    b64=$(printf '%s' "$hdr" | sed 's/^Authorization: Basic //')`,
    `    raw=$(printf '%s' "$b64" | base64 -d 2>/dev/null)`,
    `    echo "fatal: unable to access 'https://github.com/${OWNER}/shaadi-mubarak.git/': Could not resolve host: github.com (leaked credential: $raw)" >&2`,
    '    exit 128',
    '  fi',
    `  if [ -f "${tmpRoot}/git-fail-notfound-authed-only" ]; then`,
    `    if [ -n "$GIT_CONFIG_VALUE_0" ]; then`,
    '      echo "remote: Repository not found." >&2',
    `      echo "fatal: repository 'https://github.com/${OWNER}/shaadi-mubarak.git' not found" >&2`,
    '      exit 128',
    '    fi',
    '  fi',
    // Pass1 A10-L1: private-repo shape — bare clone auth-fails, an
    // authed clone succeeds (mint happens only after the bare auth
    // failure now).
    `  if [ -f "${tmpRoot}/git-fail-bare-only" ]; then`,
    `    if [ -z "$GIT_CONFIG_VALUE_0" ]; then`,
    `      echo "fatal: could not read Username for 'https://github.com': No such device or address" >&2`,
    '      exit 128',
    '    fi',
    '  fi',
    // Pass1 A10-L1 audit-8(c) shape: bare auth-fails (→ mint), then
    // the authed clone fails NON-auth echoing the raw credential.
    `  if [ -f "${tmpRoot}/git-fail-bare-auth-authed-echo" ]; then`,
    `    if [ -z "$GIT_CONFIG_VALUE_0" ]; then`,
    `      echo "fatal: could not read Username for 'https://github.com': No such device or address" >&2`,
    '      exit 128',
    '    fi',
    `    hdr=$(cat "${tmpRoot}/git-last-header.txt" 2>/dev/null)`,
    `    b64=$(printf '%s' "$hdr" | sed 's/^Authorization: Basic //')`,
    `    raw=$(printf '%s' "$b64" | base64 -d 2>/dev/null)`,
    `    echo "fatal: unable to access 'https://github.com/${OWNER}/shaadi-mubarak.git/': Could not resolve host: github.com (leaked credential: $raw)" >&2`,
    '    exit 128',
    '  fi',
    `  if [ -f "${tmpRoot}/git-fail-ratelimit" ]; then`,
    `    echo "fatal: unable to access 'https://github.com/${OWNER}/shaadi-mubarak.git/': The requested URL returned error: 403" >&2`,
    `    echo "remote: API rate limit exceeded" >&2`,
    '    exit 128',
    '  fi',
    '  mkdir -p "$dest/src"',
    `  if [ -f "${tmpRoot}/git-with-node-modules" ]; then`,
    '    mkdir -p "$dest/node_modules/pkg" "$dest/.git"',
    '    printf "ref: refs/heads/develop\\n" > "$dest/.git/HEAD"',
    '    i=0; while [ $i -lt 250 ]; do printf "x" > "$dest/node_modules/pkg/f$i.js"; i=$((i+1)); done',
    '  fi',
    '  printf "<!doctype html><html><body>shaadi mubarak</body></html>\\n" > "$dest/index.html"',
    '  printf "export default function App() { return null; }\\n" > "$dest/src/App.tsx"',
    '  printf "# shaadi-mubarak (imported)\\n" > "$dest/README.md"',
    '  exit 0',
    'fi',
    'echo "fake git: unsupported args: $*" >&2',
    'exit 1',
    '',
  ].join('\n'),
  'utf-8',
);
fs.chmodSync(path.join(fakeBin, 'git'), 0o755);
const origPath = process.env.PATH || '';
process.env.PATH = `${fakeBin}:${origPath}`;

const { setSessionOwnersFileForTests, setSessionOwnersMirrorForTests } = await import('../sessionOwnership.ts');
setSessionOwnersFileForTests(path.join(tmpRoot, 'data', 'session-owners.json'));
setSessionOwnersMirrorForTests(null);

// R2-P2-S09-C1: the App-token mint is owner-pairing-only. PAIRING_X is
// the owner pairing for the mint checks below (first registration
// claims ownership); the gate checks at the end use non-owner, null,
// malformed, and revoked pairings against the same worker stub.
const { registerPairing, adoptOwnerPairing, revokePairing, isOwnerPairing, setPairingRegistryFileForTests, setPairingRegistryMirrorForTests } = await import('../pairingRegistry.ts');
setPairingRegistryFileForTests(path.join(tmpRoot, 'data', 'pairings.json'));
setPairingRegistryMirrorForTests(null);
registerPairing(PAIRING_X);

const { executeServerTool } = await import('../geminiService.ts');
const { storeGitHubToken, storeLegacyGitHubTokenForTests, getGitHubTokenWithError, getGitHubToken, deleteStoredGitHubToken } = await import('../githubAuth.ts');
const { resolveGitHubAppInstallationId } = await import('../githubAppToken.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks++;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

function readGitEnv(): string {
  try { return fs.readFileSync(path.join(tmpRoot, 'git-env.txt'), 'utf-8'); } catch { return ''; }
}

function readGitAttempts(): string[] {
  try {
    return fs.readFileSync(path.join(tmpRoot, 'git-attempts.log'), 'utf-8').trim().split('\n').filter((l) => l.length > 0);
  } catch { return []; }
}

function clearGitControl(): void {
  for (const f of ['git-fail-auth', 'git-fail-auth-echo', 'git-fail-authed-only', 'git-fail-dead-only', 'git-fail-network', 'git-fail-non-auth-raw-echo', 'git-fail-notfound-authed-only', 'git-fail-ratelimit', 'git-fail-bare-only', 'git-fail-bare-auth-authed-echo', 'git-with-node-modules', 'git-env.txt', 'git-attempts.log', 'git-last-header.txt']) {
    try { fs.unlinkSync(path.join(tmpRoot, f)); } catch { /* absent: fine */ }
  }
}

// --- Stubbed GitHub API (global fetch) -------------------------------------
// Intercepts api.github.com only; every other fetch (e.g. the local
// worker stub on 127.0.0.1) passes through to the real fetch. Used to
// store a "dead" token without live GitHub (storeGitHubToken validates
// via GET /user) and to make getAuthenticated() answer 401/500.
const realFetch = globalThis.fetch;
function stubGitHubApi(status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://api.github.com/')) {
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', 'x-oauth-scopes': 'repo', ...extraHeaders },
      });
    }
    return realFetch(input, init);
  }) as typeof fetch;
}
function restoreFetch(): void {
  globalThis.fetch = realFetch;
}

async function doImport(pairingId: string | null = PAIRING_X): Promise<Record<string, unknown>> {
  return (await executeServerTool(
    'github_import',
    { repoUrl: REPO_URL },
    undefined,
    { sessionId: 'turn-session-priv', pairingId },
  )) as Record<string, unknown>;
}

async function doImportUrl(repoUrl: string, pairingId: string = PAIRING_X): Promise<Record<string, unknown>> {
  return (await executeServerTool(
    'github_import',
    { repoUrl },
    undefined,
    { sessionId: 'turn-session-priv', pairingId },
  )) as Record<string, unknown>;
}

function useWorker(): void {
  process.env.BROWSER_WORKER_URL = WORKER_URL;
  process.env.BROWSER_WORKER_KEY = WORKER_KEY;
}

function noWorker(): void {
  process.env.BROWSER_WORKER_URL = '';
  process.env.BROWSER_WORKER_KEY = '';
  delete process.env.GITHUB_APP_INSTALLATION_ID;
}

try {
  // (a) No stored token + mint OK: the clone succeeds and fake git sees
  // the minted token as the Authorization extraheader.
  await check('no stored token + mint OK: clone succeeds with the minted token as extraheader', async () => {
    useWorker();
    workerMode = 'ok';
    mintCalls = 0;
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-bare-only'), '', 'utf-8');
    const res = await doImport();
    assert.strictEqual(res.success, true, `expected import success, got ${JSON.stringify(res)}`);
    assert.strictEqual(mintCalls, 1, 'the worker mint endpoint must be called exactly once (after the bare auth failure)');
    assert.strictEqual(lastMintInstallationId, INSTALLATION_ID, `mint must target the owner-matching installation, got ${String(lastMintInstallationId)}`);
    assert.ok(workerRequests.some((r) => r.path === '/api/github/installations' && r.apiKey === WORKER_KEY), 'installations list must be fetched with the worker key');
    const env = readGitEnv();
    assert.ok(env.includes('COUNT=1'), `fake git must see one GIT_CONFIG entry, got: ${env}`);
    assert.ok(env.includes('KEY0=http.https://github.com/.extraheader'), `fake git must see the extraheader key, got: ${env}`);
    assert.ok(env.includes(`VALUE0=Authorization: Basic ${MINTED_B64}`), `fake git must see the minted token as the Authorization header, got: ${env}`);
    assert.ok(String(res.message || '').includes('shaadi-mubarak'), 'success message must name the repo');
  });

  // Resolution (1): GITHUB_APP_INSTALLATION_ID wins even when the worker
  // records no installation for the owner.
  await check('GITHUB_APP_INSTALLATION_ID env wins when no installation is recorded', async () => {
    useWorker();
    workerMode = 'no-installations';
    process.env.GITHUB_APP_INSTALLATION_ID = String(INSTALLATION_ID);
    mintCalls = 0;
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-bare-only'), '', 'utf-8');
    try {
      const res = await doImport();
      assert.strictEqual(res.success, true, `expected import success, got ${JSON.stringify(res)}`);
      assert.strictEqual(mintCalls, 1, 'mint must still be attempted with the env installation id');
      assert.strictEqual(lastMintInstallationId, INSTALLATION_ID, `mint must target the env installation id, got ${String(lastMintInstallationId)}`);
      assert.ok(readGitEnv().includes(`VALUE0=Authorization: Basic ${MINTED_B64}`), 'fake git must see the minted token header');
    } finally {
      delete process.env.GITHUB_APP_INSTALLATION_ID;
    }
  });

  // Resolution (2b, audit finding 3): exactly one recorded
  // installation whose account login is KNOWN but does not match the
  // owner is NOT used — it belongs to someone else. Resolution refuses,
  // naming the recorded login and asking for
  // GITHUB_APP_INSTALLATION_ID, and the import never mints for it:
  // with the clone failing too, the failure is the clear private-repo
  // error, never the raw git prompt failure.
  await check('a single recorded installation with a mismatching login is refused, never used', async () => {
    useWorker();
    workerMode = 'single-other';
    delete process.env.GITHUB_APP_INSTALLATION_ID;
    let refusedMsg = '';
    try {
      await resolveGitHubAppInstallationId(OWNER);
    } catch (err: unknown) {
      refusedMsg = err instanceof Error ? err.message : String(err);
    }
    assert.ok(refusedMsg.includes('someone-else'), `resolution must name the recorded login, got: ${refusedMsg}`);
    assert.ok(refusedMsg.includes('GITHUB_APP_INSTALLATION_ID'), `resolution must ask for GITHUB_APP_INSTALLATION_ID, got: ${refusedMsg}`);
    mintCalls = 0;
    lastMintInstallationId = null;
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-auth'), '', 'utf-8');
    const res = await doImport();
    assert.strictEqual(mintCalls, 0, 'the mint endpoint must never be called for the wrong owner\'s installation');
    assert.strictEqual(lastMintInstallationId, null, 'no mint must target installation 999001');
    assert.strictEqual(res.success, undefined, `expected import failure, got ${JSON.stringify(res)}`);
    const err = String(res.error || '');
    assert.ok(!err.includes('could not read Username'), `error must never surface the raw git prompt failure, got: ${err}`);
    assert.ok(err.toLowerCase().includes('private'), `error must say the repo looks private or does not exist, got: ${err}`);
    assert.ok(err.includes('Connect GitHub'), `error must tell the user to connect GitHub, got: ${err}`);
  });

  // (b1) No installation recorded: the live git prompt failure becomes a
  // clear private-repo error — never the raw failure text.
  await check('no matching installation: clear private-repo error, never the raw git prompt failure', async () => {
    useWorker();
    workerMode = 'no-installations';
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-auth'), '', 'utf-8');
    const res = await doImport();
    assert.strictEqual(res.success, undefined, `expected import failure, got ${JSON.stringify(res)}`);
    const err = String(res.error || '');
    assert.ok(!err.includes('could not read Username'), `error must never surface the raw git prompt failure, got: ${err}`);
    assert.ok(err.toLowerCase().includes('private'), `error must say the repo looks private, got: ${err}`);
    assert.ok(err.includes('does not exist'), `error must say the repo may not exist either (a nonexistent repo fails identically), got: ${err}`);
    assert.ok(err.includes('Connect GitHub'), `error must tell the user to connect GitHub, got: ${err}`);
    assert.ok(err.includes('GitHub App'), `error must mention the GitHub App install, got: ${err}`);
  });

  // (b2) Mint endpoint 503: same clear error, and the worker's error text
  // is surfaced only in the server log, not as a git failure.
  await check('mint failure (503): clear private-repo error, never the raw git prompt failure', async () => {
    useWorker();
    workerMode = 'mint-503';
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-auth'), '', 'utf-8');
    const res = await doImport();
    assert.strictEqual(res.success, undefined, `expected import failure, got ${JSON.stringify(res)}`);
    const err = String(res.error || '');
    assert.ok(!err.includes('could not read Username'), `error must never surface the raw git prompt failure, got: ${err}`);
    assert.ok(err.toLowerCase().includes('private'), `error must say the repo looks private, got: ${err}`);
    assert.ok(err.includes('Connect GitHub'), `error must tell the user to connect GitHub, got: ${err}`);
  });

  // (c) Public clone with no token anywhere still works bare: no worker,
  // no stored token, no env id — git sees no Authorization extraheader.
  await check('public clone with no token anywhere still works bare', async () => {
    noWorker();
    clearGitControl();
    const res = await doImport();
    assert.strictEqual(res.success, true, `expected bare import success, got ${JSON.stringify(res)}`);
    const env = readGitEnv();
    assert.ok(!env.includes('Authorization:'), `bare clone must carry no Authorization header, got: ${env}`);
  });

  // (d) The minted token string never appears in any returned error text:
  // the clone fails with an auth error that ECHOES the last Authorization
  // header git was given — including on the bare retry, which leaks the
  // previous attempt's header — so the scrub backstop must remove both
  // the raw token and its base64 form. The chain is exhausted (minted
  // failed, bare failed), so the message is the clear private-repo error.
  await check('minted token never appears in error text when the authed clone fails', async () => {
    useWorker();
    workerMode = 'ok';
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-auth-echo'), '', 'utf-8');
    const res = await doImport();
    assert.strictEqual(res.success, undefined, `expected import failure, got ${JSON.stringify(res)}`);
    const err = String(res.error || '');
    assert.ok(!err.includes(MINTED_TOKEN), `error must never contain the minted token, got: ${err}`);
    assert.ok(!err.includes(MINTED_B64), `error must never contain the minted token's base64 form, got: ${err}`);
    assert.ok(!err.includes('could not read Username'), `error must not surface the raw git failure, got: ${err}`);
    assert.ok(err.toLowerCase().includes('private'), `error must say the repo looks private, got: ${err}`);
    assert.ok(err.includes('Connect GitHub'), `error must tell the user to connect GitHub, got: ${err}`);
    assert.ok(err.includes('GitHub App'), `error must mention the GitHub App install, got: ${err}`);
  });

  // (e) NEW — dead stored token + public repo (the corrected live
  // diagnosis, N-Final): the clone carrying the dead token fails with
  // an auth error, the mint finds no installation, the bare retry
  // succeeds, and the import returns success WITH a note saying the
  // credential was rejected. The dead token never appears in the
  // returned message.
  await check('dead stored token + public repo: token refused pre-clone (S06-L9 live-verify), bare clone succeeds with a note', async () => {
    // Store the dead token: the GitHub API is stubbed, so the
    // connect-time validation sees a valid-looking `repo`-scoped user.
    stubGitHubApi(200, { login: OWNER, id: 276883834, avatar_url: 'https://avatars.githubusercontent.com/u/276883834?v=4' });
    try {
      await storeGitHubToken(DEAD_TOKEN, 'pat', PAIRING_X);
    } finally {
      restoreFetch();
    }
    useWorker();
    workerMode = 'no-installations';
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-authed-only'), '', 'utf-8');
    // Merge (S06-L9): resolveGitHubToken live-verifies — stub the 401
    // so the dead token is refused before any clone carries it.
    stubGitHubApi(401, { message: 'Bad credentials' });
    let res;
    try { res = await doImport(); } finally { restoreFetch(); }
    assert.strictEqual(res.success, true, `expected import success via bare retry, got ${JSON.stringify(res)}`);
    const msg = String(res.message || '');
    assert.ok(msg.includes('without credentials'), `success message must note the credential was rejected, got: ${msg}`);
    assert.ok(!msg.includes(DEAD_TOKEN), `success message must never contain the dead token, got: ${msg}`);
    assert.ok(!msg.includes(DEAD_B64), `success message must never contain the dead token's base64 form, got: ${msg}`);
    const attempts = readGitAttempts();
    assert.strictEqual(attempts.length, 1, `expected exactly 1 clone attempt (bare; dead token refused pre-clone), got: ${JSON.stringify(attempts)}`);
    assert.strictEqual(attempts[0], 'VALUE0=', `the only attempt must be bare (no Authorization header), got: ${String(attempts[0])}`);
    assert.ok(!attempts.join(' ').includes(DEAD_B64), 'the dead token must never be sent');
  });

  // (f) NEW — a dead env token is refused at the source: a 401 from
  // getAuthenticated() makes getGitHubTokenWithError return null + a
  // clear error instead of returning the dead token. A 500 (or a
  // transport failure) still falls through and returns the token —
  // only a 401/403 proves the token is dead.
  await check('dead env token refused by getGitHubTokenWithError on 401; 500/network still fall through', async () => {
    const envDead = 'ghp_deadenvtoken0000000000000000000000';
    process.env.GITHUB_TOKEN = envDead;
    // C1b: the env fallback is owner-pairing-only, and a stored token
    // would shadow it — clear both slots, then resolve as the owner.
    await deleteStoredGitHubToken(PAIRING_X);
    await deleteStoredGitHubToken(null);
    try {
      stubGitHubApi(401, { message: 'Bad credentials', documentation_url: 'https://docs.github.com/rest' });
      const refused = await getGitHubTokenWithError(PAIRING_X);
      assert.strictEqual(refused.token, null, `401 must refuse the env token, got: ${JSON.stringify(refused)}`);
      assert.ok(String(refused.error || '').includes('rejected by GitHub'), `401 refusal must say the token was rejected, got: ${String(refused.error || '')}`);
      assert.ok(String(refused.error || '').includes('401'), `401 refusal must name the status, got: ${String(refused.error || '')}`);
      assert.strictEqual(await getGitHubToken(PAIRING_X), null, 'getGitHubToken must also see no token after a 401 refusal');
      restoreFetch();

      stubGitHubApi(500, { message: 'Server Error' });
      const kept500 = await getGitHubTokenWithError(PAIRING_X);
      assert.strictEqual(kept500.token?.token, envDead, `a 500 must fall through and keep the token, got: ${JSON.stringify(kept500)}`);
      assert.strictEqual(kept500.error, null, 'a 500 must not report a credential error');
      restoreFetch();

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).startsWith('https://api.github.com/')) throw new Error('fetch failed');
        return realFetch(input, init);
      }) as typeof fetch;
      const keptNet = await getGitHubTokenWithError(PAIRING_X);
      assert.strictEqual(keptNet.token?.token, envDead, `a transport failure must fall through and keep the token, got: ${JSON.stringify(keptNet)}`);
    } finally {
      restoreFetch();
      delete process.env.GITHUB_TOKEN;
    }
  });

  // Audit finding 8(a) — stored-dead → mint OK → minted clone
  // succeeds. The clone carrying the dead stored token fails with an
  // auth error; the retry mints an installation token and the minted
  // clone succeeds, so the import returns success with NO "without
  // credentials" note (the bare retry was never needed).
  await check('audit-8(a) stored-dead token + mint OK: bare auth-fails, minted clone succeeds (dead token refused pre-clone)', async () => {
    stubGitHubApi(200, { login: OWNER, id: 276883834, avatar_url: 'https://avatars.githubusercontent.com/u/276883834?v=4' });
    try {
      await storeGitHubToken(DEAD_TOKEN, 'pat', PAIRING_X);
    } finally {
      restoreFetch();
    }
    useWorker();
    workerMode = 'ok';
    mintCalls = 0;
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-bare-only'), '', 'utf-8');
    stubGitHubApi(401, { message: 'Bad credentials' });
    let res;
    try { res = await doImport(); } finally { restoreFetch(); }
    assert.strictEqual(res.success, true, `expected import success via the minted token, got ${JSON.stringify(res)}`);
    assert.strictEqual(mintCalls, 1, 'the worker mint endpoint must be called exactly once');
    assert.strictEqual(lastMintInstallationId, INSTALLATION_ID, `mint must target the owner-matching installation, got ${String(lastMintInstallationId)}`);
    const msg = String(res.message || '');
    assert.ok(!msg.includes('without credentials'), `success message must NOT carry the bare-retry note, got: ${msg}`);
    assert.ok(!msg.includes(DEAD_TOKEN) && !msg.includes(MINTED_TOKEN), `success message must never contain a token, got: ${msg}`);
    const attempts = readGitAttempts();
    assert.strictEqual(attempts.length, 2, `expected 2 clone attempts (bare auth-fail, then minted; dead token refused pre-clone), got: ${JSON.stringify(attempts)}`);
    assert.ok(attempts[1].includes(`Authorization: Basic ${MINTED_B64}`), `the minted attempt must carry the minted token, got: ${String(attempts[1])}`);
    assert.ok(!attempts.join(' ').includes(DEAD_B64), 'the dead token must never be sent');
    assert.ok(readGitEnv().includes(`VALUE0=Authorization: Basic ${MINTED_B64}`), 'fake git must see the minted token header on the winning attempt');
  });

  // Audit finding 8(b) — a NON-auth clone failure is NOT retried:
  // exactly 1 attempt, and the raw failure (not the private-repo
  // error) is returned.
  await check('audit-8(b) non-auth clone failure is not retried: exactly 1 attempt, raw error surfaced', async () => {
    noWorker();
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-network'), '', 'utf-8');
    const res = await doImport();
    assert.strictEqual(res.success, undefined, `expected import failure, got ${JSON.stringify(res)}`);
    const err = String(res.error || '');
    assert.ok(err.includes('Could not resolve host'), `error must surface the raw network failure, got: ${err}`);
    assert.ok(!err.toLowerCase().includes('private'), `a network failure must never be reported as a private repo, got: ${err}`);
    const attempts = readGitAttempts();
    assert.strictEqual(attempts.length, 1, `a non-auth failure must not be retried, got ${String(attempts.length)} attempt(s): ${JSON.stringify(attempts)}`);
  });

  // Audit finding 1 (anchoring) — a `401`/`403` inside a repo or owner
  // name in an otherwise non-auth error must NOT be misclassified as
  // an auth failure: the clone of `repo401` failing with a network
  // error is still exactly 1 attempt, never the retry chain.
  await check('audit-1(b2) 401 inside a repo name in a non-auth error is not misclassified as auth', async () => {
    noWorker();
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-network'), '', 'utf-8');
    const res = await doImportUrl('faridahmed6682-bussiness/repo401');
    assert.strictEqual(res.success, undefined, `expected import failure, got ${JSON.stringify(res)}`);
    const err = String(res.error || '');
    assert.ok(err.includes('repo401'), `error must carry the failing repo URL, got: ${err}`);
    assert.ok(err.includes('Could not resolve host'), `error must surface the raw network failure, got: ${err}`);
    assert.ok(!err.toLowerCase().includes('private'), `a network failure must never be reported as a private repo, got: ${err}`);
    const attempts = readGitAttempts();
    assert.strictEqual(attempts.length, 1, `the 401 in the repo name must not trigger the auth retry chain, got ${String(attempts.length)} attempt(s)`);
  });

  // Audit finding 8(c) — the scrub backstop must remove the RAW token
  // from error text, not only its base64 form. The fake git fails with
  // a NON-auth error that echoes the last Authorization header DECODED
  // (`x-access-token:<raw token>`), so the returned error embeds the
  // scrubbed text (unlike the private-repo error, which never embeds
  // git output). Two sub-cases: a fresh pairing with no stored token
  // (minted token echoed) and the dead-stored-token pairing (dead
  // token echoed).
  await check('audit-8(c) raw token in error text is scrubbed, not only its base64 form', async () => {
    const PAIRING_FRESH = 'b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7';
    // Owner-adopted second browser (R2-P2-S09-C1): the mint path is
    // owner-only, so the fresh pairing must be an owner pairing for
    // the minted-token echo sub-case to reach the mint at all.
    registerPairing(PAIRING_FRESH);
    adoptOwnerPairing(PAIRING_FRESH);
    useWorker();
    workerMode = 'ok';
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-bare-auth-authed-echo'), '', 'utf-8');
    const resMinted = await doImport(PAIRING_FRESH);
    assert.strictEqual(resMinted.success, undefined, `expected import failure, got ${JSON.stringify(resMinted)}`);
    const errMinted = String(resMinted.error || '');
    assert.ok(errMinted.includes('Could not resolve host'), `error must surface the raw network failure, got: ${errMinted}`);
    assert.ok(!errMinted.includes(MINTED_TOKEN), `error must never contain the minted token RAW, got: ${errMinted}`);
    assert.ok(!errMinted.includes(MINTED_B64), `error must never contain the minted token base64, got: ${errMinted}`);
    assert.ok((errMinted.includes('[REDACTED]') || errMinted.includes('[key-redacted]')), `error must show the scrubbed token as [REDACTED], got: ${errMinted}`);
    assert.strictEqual(readGitAttempts().length, 2, 'bare auth-fail + minted non-auth failure: the non-auth failure must not be retried further');

    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-bare-auth-authed-echo'), '', 'utf-8');
    const resDead = await doImport();
    assert.strictEqual(resDead.success, undefined, `expected import failure, got ${JSON.stringify(resDead)}`);
    const errDead = String(resDead.error || '');
    assert.ok(errDead.includes('Could not resolve host'), `error must surface the raw network failure, got: ${errDead}`);
    assert.ok(!errDead.includes(DEAD_TOKEN), `error must never contain the dead stored token RAW, got: ${errDead}`);
    assert.ok(!errDead.includes(DEAD_B64), `error must never contain the dead stored token base64, got: ${errDead}`);
    assert.ok((errDead.includes('[REDACTED]') || errDead.includes('[key-redacted]')), `error must show the scrubbed token as [REDACTED], got: ${errDead}`);
    assert.strictEqual(readGitAttempts().length, 2, 'bare auth-fail + minted non-auth failure: the non-auth failure must not be retried further');
  });

  // Audit finding 1 — GitHub's valid-credential-no-access shape
  // (`remote: Repository not found.` / `fatal: repository '...' not
  // found`) is an auth failure too: the authed attempt fails, the mint
  // finds no installation, the bare retry succeeds, and the import
  // returns success WITH the "without credentials" note.
  await check('audit-1 repository-not-found shape is treated as auth failure: bare retry succeeds', async () => {
    useWorker();
    workerMode = 'no-installations';
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-notfound-authed-only'), '', 'utf-8');
    stubGitHubApi(401, { message: 'Bad credentials' });
    let res;
    try { res = await doImport(); } finally { restoreFetch(); }
    assert.strictEqual(res.success, true, `expected import success via bare retry, got ${JSON.stringify(res)}`);
    const msg = String(res.message || '');
    assert.ok(msg.includes('without credentials'), `success message must note the credential was rejected, got: ${msg}`);
    assert.ok(!msg.includes(DEAD_TOKEN), `success message must never contain the dead token, got: ${msg}`);
    const attempts = readGitAttempts();
    assert.strictEqual(attempts.length, 1, `expected exactly 1 clone attempt (bare; dead token refused pre-clone), got: ${JSON.stringify(attempts)}`);
    assert.strictEqual(attempts[0], 'VALUE0=', `the only attempt must be bare (no Authorization header), got: ${String(attempts[0])}`);
  });

  // M6+M2 (pass2): committed node_modules is deleted (not limit-exempt
  // kept), and the clone's default branch is reported.
  await check('M6/M2 committed node_modules deleted; default branch captured', async () => {
    noWorker();
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-with-node-modules'), '', 'utf-8');
    const res = await doImport();
    assert.strictEqual(res.success, true, `expected success, got ${JSON.stringify(res)}`);
    assert.ok(String(res.message || '').includes('Default branch: "develop".'), `message must name default branch, got: ${String(res.message || '')}`);
    const m = /projects\/(import_[A-Za-z0-9_.-]+)\//.exec(String(res.message || ''));
    assert.ok(m, 'import id in message');
    assert.ok(!fs.existsSync(path.join(tmpRoot, 'projects', m[1], 'node_modules')), 'node_modules must be deleted');
    clearGitControl();
  });

  // L2 (pass2): rate-limit 403 is named as rate limiting, not retried
  // down the credential chain, not reported as not-connected.
  await check('L2 rate-limit clone failure: named, single attempt', async () => {
    noWorker();
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-ratelimit'), '', 'utf-8');
    const res = await doImport();
    assert.strictEqual(res.success, undefined);
    assert.match(String(res.error || ''), /rate-limited/i);
    assert.strictEqual(readGitAttempts().length, 1);
    clearGitControl();
  });

  // L2/L7 (pass2): env token with surrounding whitespace is trimmed,
  // and a rate-limit 403 does not refuse it as dead.
  await check('L2/L7 env token trimmed; rate-limit 403 keeps it', async () => {
    process.env.GITHUB_TOKEN = '  env-token-value  ';
    try {
      stubGitHubApi(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
      // C1b (merged on top of S09): the env fallback is owner-only —
      // a null pairing resolves nothing, so run as a fresh
      // owner-adopted pairing with no stored token (PAIRING_X still
      // holds the dead stored token from audit-8(a)).
      const PAIRING_ENV_OWNER = 'e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0';
      registerPairing(PAIRING_ENV_OWNER);
      adoptOwnerPairing(PAIRING_ENV_OWNER);
      assert.strictEqual((await getGitHubTokenWithError(null)).token, null, 'C1b: null pairing must not resolve the env token');
      const kept = await getGitHubTokenWithError(PAIRING_ENV_OWNER);
      assert.strictEqual(kept.token?.token, 'env-token-value');
    } finally {
      restoreFetch();
      delete process.env.GITHUB_TOKEN;
    }
  });

  // R2-P2-S09-C1 (Pass 2 Critical) — the minted App token is
  // owner-pairing-only. A non-owner pairing with no stored token must
  // never trigger a mint: a private repo fails with the clear error
  // after ONE bare attempt, and a public repo still clones bare.
  const PAIRING_STRANGER = 'c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8';
  registerPairing(PAIRING_STRANGER); // second registration: NOT owner
  await check('C1 non-owner pairing + private repo: no mint, one bare attempt, clear private error', async () => {
    assert.strictEqual(isOwnerPairing(PAIRING_STRANGER), false, 'stranger pairing must not be an owner pairing');
    useWorker();
    workerMode = 'ok';
    mintCalls = 0;
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-auth'), '', 'utf-8');
    const res = await doImport(PAIRING_STRANGER);
    assert.strictEqual(mintCalls, 0, 'a non-owner pairing must never trigger an installation-token mint');
    assert.strictEqual(res.success, undefined, `expected import failure, got ${JSON.stringify(res)}`);
    const err = String(res.error || '');
    assert.ok(err.toLowerCase().includes('private'), `error must say the repo looks private, got: ${err}`);
    assert.ok(!err.includes(MINTED_TOKEN), `error must never contain a minted token, got: ${err}`);
    const attempts = readGitAttempts();
    assert.strictEqual(attempts.length, 1, `expected exactly 1 bare attempt, got: ${JSON.stringify(attempts)}`);
    assert.strictEqual(attempts[0], 'VALUE0=', `the only attempt must be bare, got: ${String(attempts[0])}`);
  });

  await check('C1 non-owner pairing + public repo: bare clone still works, no mint', async () => {
    useWorker();
    workerMode = 'ok';
    mintCalls = 0;
    clearGitControl();
    const res = await doImport(PAIRING_STRANGER);
    assert.strictEqual(res.success, true, `expected bare import success, got ${JSON.stringify(res)}`);
    assert.strictEqual(mintCalls, 0, 'a non-owner public import must not mint either');
    assert.ok(!readGitEnv().includes('Authorization:'), 'bare clone must carry no Authorization header');
  });

  // C1: a non-owner's OWN stored token still works (stored → bare),
  // but its rejection must NOT fall through to a mint.
  await check('C1 non-owner dead stored token: refused pre-clone (S06-L9), bare only, never a mint', async () => {
    stubGitHubApi(200, { login: 'stranger', id: 42, avatar_url: 'https://avatars.githubusercontent.com/u/42?v=4' });
    try {
      await storeGitHubToken(DEAD_TOKEN, 'pat', PAIRING_STRANGER);
    } finally {
      restoreFetch();
    }
    useWorker();
    workerMode = 'ok';
    mintCalls = 0;
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-dead-only'), '', 'utf-8');
    stubGitHubApi(401, { message: 'Bad credentials' });
    let res;
    try { res = await doImport(PAIRING_STRANGER); } finally { restoreFetch(); }
    assert.strictEqual(res.success, true, `expected bare import success, got ${JSON.stringify(res)}`);
    assert.strictEqual(mintCalls, 0, 'a rejected non-owner stored token must never fall through to a mint');
    const attempts = readGitAttempts();
    assert.strictEqual(attempts.length, 1, `expected exactly 1 attempt (bare; dead token refused pre-clone), got: ${JSON.stringify(attempts)}`);
    assert.strictEqual(attempts[0], 'VALUE0=', `the only attempt must be bare, got: ${String(attempts[0])}`);
    assert.ok(!attempts.join(' ').includes(DEAD_B64), 'the dead token must never be sent');
  });

  // C1 bypass shapes: null (cookie-less / signed-out) and malformed
  // pairings are never the owner, and must not reach the LEGACY
  // stored/env credential either — even with a legacy token stored
  // and a mintable installation, the only attempt is bare.
  await check('C1 null pairing: no mint and no legacy credential, bare only', async () => {
    stubGitHubApi(200, { login: OWNER, id: 276883834, avatar_url: 'https://avatars.githubusercontent.com/u/276883834?v=4' });
    try {
      await storeLegacyGitHubTokenForTests(DEAD_TOKEN, 'pat'); // legacy slot
    } finally {
      restoreFetch();
    }
    useWorker();
    workerMode = 'ok';
    mintCalls = 0;
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-authed-only'), '', 'utf-8');
    const res = await doImport(null);
    assert.strictEqual(res.success, true, `expected bare import success, got ${JSON.stringify(res)}`);
    assert.strictEqual(mintCalls, 0, 'a null pairing must never trigger a mint');
    const attempts = readGitAttempts();
    assert.strictEqual(attempts.length, 1, `expected exactly 1 bare attempt (no legacy credential), got: ${JSON.stringify(attempts)}`);
    assert.strictEqual(attempts[0], 'VALUE0=', `the only attempt must be bare, got: ${String(attempts[0])}`);
    assert.ok(!String(res.message || '').includes('without credentials'), 'no credential was sent, so no rejected-credential note');
  });

  await check('C1 malformed pairing + private repo: no mint, clear private error', async () => {
    useWorker();
    workerMode = 'ok';
    mintCalls = 0;
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-auth'), '', 'utf-8');
    const res = await doImport('not-a-pairing');
    assert.strictEqual(mintCalls, 0, 'a malformed pairing must never trigger a mint');
    assert.strictEqual(res.success, undefined, `expected import failure, got ${JSON.stringify(res)}`);
    assert.ok(String(res.error || '').toLowerCase().includes('private'), `error must say the repo looks private, got: ${String(res.error || '')}`);
    const attempts = readGitAttempts();
    assert.strictEqual(attempts.length, 1, `expected exactly 1 bare attempt, got: ${JSON.stringify(attempts)}`);
    assert.strictEqual(attempts[0], 'VALUE0=', `the only attempt must be bare, got: ${String(attempts[0])}`);
  });

  // C1: a revoked owner pairing loses the mint immediately.
  await check('C1 revoked owner pairing: no mint after revocation', async () => {
    const PAIRING_REVOKED_OWNER = 'd4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9';
    registerPairing(PAIRING_REVOKED_OWNER);
    adoptOwnerPairing(PAIRING_REVOKED_OWNER);
    assert.strictEqual(isOwnerPairing(PAIRING_REVOKED_OWNER), true, 'adopted pairing must start as owner');
    revokePairing(PAIRING_REVOKED_OWNER);
    assert.strictEqual(isOwnerPairing(PAIRING_REVOKED_OWNER), false, 'revoked pairing must not remain owner');
    useWorker();
    workerMode = 'ok';
    mintCalls = 0;
    clearGitControl();
    fs.writeFileSync(path.join(tmpRoot, 'git-fail-auth'), '', 'utf-8');
    const res = await doImport(PAIRING_REVOKED_OWNER);
    assert.strictEqual(mintCalls, 0, 'a revoked owner pairing must never trigger a mint');
    assert.strictEqual(res.success, undefined, `expected import failure, got ${JSON.stringify(res)}`);
    assert.ok(String(res.error || '').toLowerCase().includes('private'), `error must say the repo looks private, got: ${String(res.error || '')}`);
  });
} finally {
  process.env.PATH = origPath;
  workerServer.close();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`\nAll ${String(checks)} github-import private-clone checks passed!`);
