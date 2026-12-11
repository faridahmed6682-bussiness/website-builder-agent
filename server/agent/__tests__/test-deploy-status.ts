// Deploy status — githubConnected must reflect the stored one-click token.
//
// Run: npx tsx server/agent/__tests__/test-deploy-status.ts
// Exit 0 on pass, non-zero on failure.
//
// Regression: deployStatus() used to read only process.env.GITHUB_TOKEN,
// so GET /api/deploy/status said "GitHub NOT connected" right after a
// successful Connect GitHub (OAuth), while the actual push
// (resolveGitHubToken -> getGitHubToken) would have used the stored token.
// The status must agree with the deploy path: connected when EITHER the
// stored OAuth/PAT token exists OR a VALID GITHUB_TOKEN is set. A dead
// env token — one GitHub rejects with 401/403 on validation — is
// refused (dead-env-token fix, 2026-12-10) and reports not-connected,
// so it can no longer poison clones/deploys with a bad credential.
//
// No live GitHub needed: the env-token path live-validates via
// octokit.rest.users.getAuthenticated(), so the GitHub API is stubbed
// via global fetch (same pattern as
// test-github-import-private-clone.ts) — 200 with the `repo` scope for
// a valid env token, 401 for a dead one. The stored-token case crafts
// a real AES-256-GCM token file with a known test-only encryption key
// (never a real token) and removes it again afterwards; a pre-existing
// token file, if any, is backed up and restored.

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const TEST_KEY_HEX = '11'.repeat(32); // 64 hex chars, test-only encryption key
const FAKE_TOKEN = 'gho_test-fake-token-for-deploy-status-test';
const DATA_DIR = path.resolve(process.cwd(), 'data');
const TOKEN_FILE = path.join(DATA_DIR, 'github-token.enc.json');

process.env.GITHUB_TOKEN_ENCRYPTION_KEY = TEST_KEY_HEX;

// --- Stubbed GitHub API (global fetch) -------------------------------------
// Intercepts api.github.com only; every other fetch passes through to
// the real fetch. Used to make getAuthenticated() answer 200 (valid
// env token, `repo` scope) or 401 (dead env token) without live GitHub.
// Octokit builds its request per call, so stubbing here — before each
// deployStatus() call — is enough; restore afterwards so no stub leaks
// into the next check.
const realFetch = globalThis.fetch;
function stubGitHubApi(status: number, body: unknown): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://api.github.com/')) {
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', 'x-oauth-scopes': 'repo' },
      });
    }
    return realFetch(input, init);
  }) as typeof fetch;
}
function restoreFetch(): void {
  globalThis.fetch = realFetch;
}

const { deployStatus } = await import('../deployService.ts');
const { getGitHubTokenWithError } = await import('../githubAuth.ts');
// C1b: the legacy stored token + env fallback are owner-pairing-only,
// so the connected cases run as a recorded owner pairing (isolated
// registry file); a null pairing must read not-connected.
const OWNER_PAIRING = 'e5'.repeat(16);
const REGISTRY_FILE = path.join(DATA_DIR, 'pairings-deploy-status-test.json');
const { registerPairing, setPairingRegistryFileForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');
await fs.rm(REGISTRY_FILE, { force: true });
setPairingRegistryFileForTests(REGISTRY_FILE);
setPairingRegistryMirrorForTests(null);
registerPairing(OWNER_PAIRING); // first registration claims ownership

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

function encryptFakeToken(): { iv: string; tag: string; data: string } {
  const key = Buffer.from(TEST_KEY_HEX, 'hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(FAKE_TOKEN, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

async function writeStoredToken(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const file = {
    ...encryptFakeToken(),
    meta: { source: 'oauth', login: 'test-user', createdAt: new Date().toISOString() },
  };
  await fs.writeFile(TOKEN_FILE, JSON.stringify(file, null, 2), { mode: 0o600 });
}

async function removeStoredToken(): Promise<void> {
  await fs.unlink(TOKEN_FILE).catch(() => undefined);
}

function setEnv(name: string, value: string | undefined): void {
  // Empty string is falsy everywhere these vars are read (Boolean(...) /
  // `if (envToken)`), so it is equivalent to unset for the checks below
  // and avoids the dynamic-delete lint rule.
  process.env[name] = value === undefined ? '' : value;
}

// Save / restore ambient state so the test never leaks into the repo.
const savedEnv: Record<string, string | undefined> = {
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  RENDER_DEPLOY_HOOK_URL: process.env.RENDER_DEPLOY_HOOK_URL,
  RENDER_API_KEY: process.env.RENDER_API_KEY,
  RENDER_SERVICE_URL: process.env.RENDER_SERVICE_URL,
};
let backupTokenFile: string | null = null;
try {
  backupTokenFile = await fs.readFile(TOKEN_FILE, 'utf-8');
} catch {
  backupTokenFile = null;
}

try {
  await check('env token set, no stored file -> connected', async () => {
    await removeStoredToken();
    setEnv('GITHUB_TOKEN', 'ghp_test-env-token');
    // A VALID env token: stub getAuthenticated() to answer 200 with
    // the `repo` scope, so the env branch accepts it.
    stubGitHubApi(200, { login: 'test-user', id: 1, avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4' });
    try {
      const s = await deployStatus({ pairingId: OWNER_PAIRING });
      assert.strictEqual(s.githubConnected, true);
      const anon = await deployStatus();
      assert.strictEqual(anon.githubConnected, false, 'C1b: null pairing must not see the env token');
    } finally {
      restoreFetch();
    }
  });

  await check('dead env token (stubbed 401) -> not connected, with the rejection error', async () => {
    await removeStoredToken();
    setEnv('GITHUB_TOKEN', 'ghp_test-env-token');
    // A DEAD env token: stub getAuthenticated() to answer 401, so the
    // dead-token refusal in getGitHubTokenWithError returns null +
    // the clear rejection error and deployStatus reports not-connected.
    stubGitHubApi(401, { message: 'Bad credentials', documentation_url: 'https://docs.github.com/rest' });
    try {
      const s = await deployStatus({ pairingId: OWNER_PAIRING });
      assert.strictEqual(s.githubConnected, false);
      const refused = await getGitHubTokenWithError(OWNER_PAIRING);
      assert.strictEqual(refused.token, null, `401 must refuse the env token, got: ${JSON.stringify(refused)}`);
      assert.ok(String(refused.error || '').includes('rejected by GitHub'), `401 refusal must say the token was rejected, got: ${String(refused.error || '')}`);
      assert.ok(String(refused.error || '').includes('401'), `401 refusal must name the status, got: ${String(refused.error || '')}`);
    } finally {
      restoreFetch();
    }
  });

  await check('no env token, no stored file -> not connected', async () => {
    await removeStoredToken();
    setEnv('GITHUB_TOKEN', undefined);
    const s = await deployStatus();
    assert.strictEqual(s.githubConnected, false);
  });

  await check('stored OAuth token, no env token -> connected (regression)', async () => {
    setEnv('GITHUB_TOKEN', undefined);
    await writeStoredToken();
    // R2-P2-S06-L9: deploy readiness live-verifies the stored
    // token, so stub GitHub accepting it. C1b: the legacy stored
    // token is visible only to the owner pairing.
    stubGitHubApi(200, { login: 'test-user', id: 1, avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4' });
    try {
      const s = await deployStatus({ pairingId: OWNER_PAIRING });
      assert.strictEqual(s.githubConnected, true);
      const anon = await deployStatus();
      assert.strictEqual(anon.githubConnected, false, 'C1b: null pairing must not see the legacy stored token');
    } finally {
      restoreFetch();
    }
  });

  await check('revoked stored token -> not connected (R2-P2-S06-L9)', async () => {
    setEnv('GITHUB_TOKEN', undefined);
    await writeStoredToken();
    stubGitHubApi(401, { message: 'Bad credentials' });
    try {
      // As the owner pairing, so the legacy token is actually in
      // scope and the live-verify refusal is what decides (a null
      // pairing would be not-connected trivially under C1b).
      const s = await deployStatus({ pairingId: OWNER_PAIRING });
      assert.strictEqual(s.githubConnected, false);
      const anon = await deployStatus();
      assert.strictEqual(anon.githubConnected, false, 'C1b: null pairing must not see the legacy stored token');
    } finally {
      restoreFetch();
    }
  });

  await check('other flags still reflect env vars only', async () => {
    await removeStoredToken();
    setEnv('GITHUB_TOKEN', undefined);
    setEnv('RENDER_DEPLOY_HOOK_URL', 'https://api.render.com/deploy/srv-test?key=test');
    setEnv('RENDER_API_KEY', undefined);
    setEnv('RENDER_SERVICE_URL', undefined);
    // R2-P3-S10-L9: the env hook counts only for the owner pairing
    // (C1b) — a null pairing must not see it as set.
    const s = await deployStatus({ pairingId: OWNER_PAIRING });
    assert.strictEqual(s.githubConnected, false);
    assert.strictEqual(s.deployHookConfigured, true);
    const anonHook = await deployStatus();
    assert.strictEqual(anonHook.deployHookConfigured, false, 'null pairing must not see the owner env hook');
    assert.strictEqual(s.renderApiConfigured, false);
    assert.strictEqual(s.serviceUrlConfigured, false);
    setEnv('RENDER_DEPLOY_HOOK_URL', undefined);
    const s2 = await deployStatus();
    assert.strictEqual(s2.deployHookConfigured, false);
  });
} finally {
  // Restore ambient state.
  restoreFetch();
  for (const [k, v] of Object.entries(savedEnv)) setEnv(k, v);
  await fs.rm(REGISTRY_FILE, { force: true });
  await removeStoredToken();
  if (backupTokenFile !== null) {
    await fs.writeFile(TOKEN_FILE, backupTokenFile, { mode: 0o600 });
  }
}

if (failures.length > 0) {
  console.error(`deploy-status: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`deploy-status: all ${String(checks)} checks passed`);
