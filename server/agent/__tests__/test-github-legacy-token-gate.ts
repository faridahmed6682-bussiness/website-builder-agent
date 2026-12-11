// C1b (Pass 2 Critical, sibling of the C1 github_import mint gate):
// the LEGACY GitHub credential — the legacy stored token slot and the
// GITHUB_TOKEN env fallback — is the OWNER's credential. A caller with
// no pairing (null), a malformed pairing, an unknown pairing, or a
// revoked pairing must never resolve it through any door
// (resolveGitHubToken behind every GitHub tool + push/deploy,
// getGitHubToken/getGitHubTokenWithError behind /api/github/status,
// /api/github/sync and deployStatus, getGitHubConnection behind
// /api/github/connection, disconnectGitHubToken, the MCP resolver).
// A valid non-owner pairing keeps ONLY its own stored token; the
// owner pairing keeps the full legacy flow (own slot, then legacy
// stored, then env).
//
// Run: npx tsx server/agent/__tests__/test-github-legacy-token-gate.ts
// Exit 0 on pass, non-zero on failure.
//
// No live GitHub: fetch is stubbed (login per fake test token), token
// files live in a temp cwd's data/ dir (chdir BEFORE importing —
// githubAuth resolves data paths at load). All tokens are fake.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const LEGACY_TOKEN = 'ghp_fake_legacy_owner_token';
const ENV_TOKEN = 'ghp_fake_env_owner_token';
const STRANGER_TOKEN = 'ghp_fake_stranger_own_token';
const UNKNOWN_TOKEN = 'ghp_fake_unknown_own_token';
const REVOKED_TOKEN = 'ghp_fake_revoked_own_token';
const OWNER_OWN_TOKEN = 'ghp_fake_owner_own_token';

const OWNER_PAIRING = 'a1'.repeat(16);
const STRANGER_PAIRING = 'b2'.repeat(16);
const REVOKED_PAIRING = 'c3'.repeat(16);
const UNKNOWN_PAIRING = 'd4'.repeat(16); // valid shape, never registered

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-legacy-gate';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.GITHUB_TOKEN = ENV_TOKEN;
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
delete process.env.AGENT_FIRESTORE_UID;

const ORIGINAL_CWD = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-legacy-gate-'));
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
process.chdir(TMP_DIR);

// Stubbed GitHub API: getAuthenticated answers a login per fake token.
const realFetch = globalThis.fetch;
const LOGIN_BY_TOKEN: Record<string, string> = {
  [LEGACY_TOKEN]: 'legacy-owner',
  [ENV_TOKEN]: 'env-owner',
  [STRANGER_TOKEN]: 'stranger',
  [UNKNOWN_TOKEN]: 'unknown-user',
  [REVOKED_TOKEN]: 'revoked-user',
  [OWNER_OWN_TOKEN]: 'owner-own',
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.startsWith('https://api.github.com/')) {
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization') || '';
    const token = auth.replace(/^Bearer\s+/i, '').replace(/^token\s+/i, '');
    const login = LOGIN_BY_TOKEN[token];
    if (!login) {
      return new Response(JSON.stringify({ message: 'Bad credentials' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({ login, id: 1, avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4' }),
      { status: 200, headers: { 'Content-Type': 'application/json', 'x-oauth-scopes': 'repo' } },
    );
  }
  return realFetch(input, init);
}) as typeof fetch;

const {
  deleteStoredGitHubToken,
  disconnectGitHubToken,
  getGitHubConnection,
  getGitHubToken,
  getGitHubTokenWithError,
  readStoredGitHubToken,
  storeGitHubToken, storeLegacyGitHubTokenForTests,
} = await import('../githubAuth.ts');
const { pushFilesToGitHub, resolveGitHubToken } = await import('../githubPush.ts');
const { deployStatus } = await import('../deployService.ts');
const { resolveGitHubMcpToken } = await import('../../mcp/servers/github.ts');
const {
  adoptOwnerPairing,
  isOwnerPairing,
  registerPairing,
  revokePairing,
  setPairingRegistryFileForTests,
  setPairingRegistryMirrorForTests,
} = await import('../pairingRegistry.ts');

setPairingRegistryFileForTests(path.join(TMP_DIR, 'data', 'pairings.json'));
setPairingRegistryMirrorForTests(null);
registerPairing(OWNER_PAIRING); // first registration claims ownership
registerPairing(STRANGER_PAIRING); // non-owner
registerPairing(REVOKED_PAIRING);
adoptOwnerPairing(REVOKED_PAIRING); // was an owner pairing…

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

async function assertNoTokenDoor(label: string, pairingId: string | null): Promise<void> {
  assert.strictEqual(await getGitHubToken(pairingId), null, `${label}: getGitHubToken must return null`);
  const withError = await getGitHubTokenWithError(pairingId);
  assert.strictEqual(withError.token, null, `${label}: getGitHubTokenWithError must return no token`);
  await assert.rejects(
    resolveGitHubToken(undefined, pairingId),
    /GitHub is not connected/,
    `${label}: resolveGitHubToken must refuse as not connected`,
  );
  const conn = await getGitHubConnection(pairingId);
  assert.strictEqual(conn.connected, false, `${label}: connection must report not connected`);
  const status = await deployStatus({ pairingId });
  assert.strictEqual(status.githubConnected, false, `${label}: deployStatus must report not connected`);
  assert.strictEqual(await resolveGitHubMcpToken(pairingId), null, `${label}: MCP resolver must return null`);
}

try {
  // Seed: legacy stored token + env token both live (the dangerous
  // production shape), revoked pairing holds its own stored token.
  await storeLegacyGitHubTokenForTests(LEGACY_TOKEN, 'pat'); // legacy slot
  await storeGitHubToken(REVOKED_TOKEN, 'pat', REVOKED_PAIRING);
  revokePairing(REVOKED_PAIRING); // …then revoked: owner powers gone
  assert.strictEqual(isOwnerPairing(OWNER_PAIRING), true, 'owner pairing must be owner');
  assert.strictEqual(isOwnerPairing(STRANGER_PAIRING), false, 'stranger must not be owner');
  assert.strictEqual(isOwnerPairing(REVOKED_PAIRING), false, 'revoked must not be owner');

  await check('C1b null pairing: no legacy stored token, no env token, any door', async () => {
    await assertNoTokenDoor('null', null);
  });

  await check('C1b malformed pairing: no legacy stored token, no env token, any door', async () => {
    await assertNoTokenDoor('malformed', 'not-a-pairing');
    await assertNoTokenDoor('empty', '');
  });

  await check('C1b unknown pairing with no own token: no legacy/env fallthrough', async () => {
    await assertNoTokenDoor('unknown', UNKNOWN_PAIRING);
  });

  await check('C1b non-owner pairing with no own token: no legacy/env fallthrough', async () => {
    await assertNoTokenDoor('stranger', STRANGER_PAIRING);
  });

  await check('C1b revoked pairing: not even its own stored token resolves', async () => {
    await assertNoTokenDoor('revoked', REVOKED_PAIRING);
  });

  await check('C1b push door: null/malformed/revoked push refuses before any GitHub call', async () => {
    for (const pairingId of [null, 'not-a-pairing', REVOKED_PAIRING, STRANGER_PAIRING]) {
      await assert.rejects(
        pushFilesToGitHub({
          pairingId,
          repo: 'some-repo',
          message: 'x',
          files: [{ repoPath: 'index.html', content: '<h1>x</h1>' }],
        }),
        /GitHub is not connected/,
        `push with pairing ${String(pairingId)} must refuse as not connected`,
      );
    }
  });

  await check('C1b disconnect door: null/malformed/revoked cannot delete or revoke the legacy token', async () => {
    for (const pairingId of [null, 'not-a-pairing', REVOKED_PAIRING]) {
      const result = await disconnectGitHubToken(pairingId);
      assert.strictEqual(result.success, false, `disconnect for ${String(pairingId)} must fail`);
    }
    const legacy = await readStoredGitHubToken(null);
    assert.strictEqual(legacy?.token, LEGACY_TOKEN, 'legacy stored token must survive refused disconnects');
  });

  await check('C1b store door: null/malformed/revoked cannot WRITE the legacy slot', async () => {
    // The write-side sibling: a cookie-less connect-pat/OAuth caller
    // used to overwrite the owner's legacy stored token with its own,
    // which the owner pairing's legacy fallthrough would then use.
    for (const pairingId of [null, 'not-a-pairing', '', REVOKED_PAIRING]) {
      await assert.rejects(
        storeGitHubToken(STRANGER_TOKEN, 'pat', pairingId),
        /Pair this browser first/,
        `store for ${String(pairingId)} must refuse`,
      );
    }
    const legacy = await readStoredGitHubToken(null);
    assert.strictEqual(legacy?.token, LEGACY_TOKEN, 'legacy stored token must survive refused stores');
  });

  await check('C1b owner pairing: legacy stored token still resolves (owner legacy flow)', async () => {
    assert.strictEqual(await resolveGitHubToken(undefined, OWNER_PAIRING), LEGACY_TOKEN);
    const got = await getGitHubToken(OWNER_PAIRING);
    assert.strictEqual(got?.token, LEGACY_TOKEN);
    const conn = await getGitHubConnection(OWNER_PAIRING);
    assert.strictEqual(conn.connected, true, 'owner connection must report connected via legacy');
    if (conn.connected) assert.strictEqual(conn.login, 'legacy-owner');
    const status = await deployStatus({ pairingId: OWNER_PAIRING });
    assert.strictEqual(status.githubConnected, true, 'owner deployStatus must report connected');
    const mcp = await resolveGitHubMcpToken(OWNER_PAIRING);
    assert.strictEqual(mcp?.token, LEGACY_TOKEN, 'owner MCP token must be the legacy token');
  });

  await check('C1b valid non-owner/unknown pairings keep ONLY their own stored token', async () => {
    await storeGitHubToken(STRANGER_TOKEN, 'pat', STRANGER_PAIRING);
    await storeGitHubToken(UNKNOWN_TOKEN, 'pat', UNKNOWN_PAIRING);
    assert.strictEqual(await resolveGitHubToken(undefined, STRANGER_PAIRING), STRANGER_TOKEN);
    assert.strictEqual(await resolveGitHubToken(undefined, UNKNOWN_PAIRING), UNKNOWN_TOKEN);
    const conn = await getGitHubConnection(STRANGER_PAIRING);
    assert.strictEqual(conn.connected, true);
    if (conn.connected) assert.strictEqual(conn.login, 'stranger');
    // Deleting the own token must NOT fall through to legacy/env.
    await deleteStoredGitHubToken(STRANGER_PAIRING);
    await assertNoTokenDoor('stranger-after-delete', STRANGER_PAIRING);
  });

  await check('C1b owner pairing: env fallback when no stored token anywhere', async () => {
    await deleteStoredGitHubToken(null); // legacy slot gone
    assert.strictEqual(await resolveGitHubToken(undefined, OWNER_PAIRING), ENV_TOKEN);
    const got = await getGitHubToken(OWNER_PAIRING);
    assert.strictEqual(got?.token, ENV_TOKEN);
    assert.strictEqual(got?.source, 'env');
    // …while null/malformed/stranger still get nothing from env.
    await assertNoTokenDoor('null-env-only', null);
    await assertNoTokenDoor('malformed-env-only', 'not-a-pairing');
    await assertNoTokenDoor('stranger-env-only', STRANGER_PAIRING);
  });

  await check('C1b owner pairing: own stored token wins over legacy and env', async () => {
    await storeLegacyGitHubTokenForTests(LEGACY_TOKEN, 'pat');
    await storeGitHubToken(OWNER_OWN_TOKEN, 'pat', OWNER_PAIRING);
    assert.strictEqual(await resolveGitHubToken(undefined, OWNER_PAIRING), OWNER_OWN_TOKEN);
    await deleteStoredGitHubToken(OWNER_PAIRING);
    assert.strictEqual(await resolveGitHubToken(undefined, OWNER_PAIRING), LEGACY_TOKEN);
  });

  await check('C1b owner disconnect still works and reports the env warning', async () => {
    const result = await disconnectGitHubToken(OWNER_PAIRING);
    assert.strictEqual(result.success, true, `owner disconnect must succeed, got ${JSON.stringify(result)}`);
    assert.ok(
      (result.message || '').includes('GITHUB_TOKEN'),
      'owner disconnect must warn the env token is still set',
    );
    assert.strictEqual(await readStoredGitHubToken(null), null, 'legacy stored token must be deleted');
  });
} finally {
  globalThis.fetch = realFetch;
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true }).catch(() => undefined);
}

if (failures.length > 0) {
  console.error(`FAIL ${String(failures.length)}/${String(checks)} checks:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS ${String(checks)}/${String(checks)} checks (test-github-legacy-token-gate)`);
