// GitHub MCP server definition — slice B.
//
// Run: npx tsx server/agent/__tests__/test-mcp-github.ts
// Exit 0 on pass, non-zero on failure.
//
// No live GitHub needed and no real credentials: the stored-token path
// is exercised by writing an AES-256-GCM token file (same shape
// githubAuth.ts stores) into a temp cwd's data/ dir (chdir BEFORE
// importing — githubAuth resolves data paths at load). Turn scoping
// (owner/non-owner, enabled/disabled) is covered by the production
// path in test-mcp-client.ts, not by a per-server gate here — the
// per-server gate was removed as dead code (audit slice 21, L6).
// The token value below is a fake test string, never a real credential.
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TEST_SERVER_TOKEN = 'test-mcp-github-server-token';
const TEST_TOKEN = 'test-mcp-github-fake-token-0123456789abcdef';
const TEST_UID = 'test-mcp-github-uid';
// A valid pairing id (32 lowercase hex chars, the shape
// normalizePairingId accepts) — the MCP path now refuses null
// pairings outright (F3/F4), so positive-path tests must use one.
const TEST_PAIRING_ID = 'a1'.repeat(16);

process.env.SERVER_AUTH_TOKEN = TEST_SERVER_TOKEN;
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.GITHUB_TOKEN = '';
process.env.MCP_GITHUB_ENABLED = '';
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
delete process.env.AGENT_FIRESTORE_UID;

const ORIGINAL_CWD = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-mcp-github-'));
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
process.chdir(TMP_DIR);

// Capture console output while the real (fake) token is in play, so a
// leaked token in any log/error line is caught by the data, not by eye.
const capturedOutput: string[] = [];
const realLog = console.log;
const realError = console.error;
const realWarn = console.warn;
function capture(...args: unknown[]): void {
  capturedOutput.push(args.map((a) => String(a)).join(' '));
}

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

try {
  const githubMcp = await import('../../mcp/servers/github.ts');
  const { deriveGitHubTokenKey } = await import('../githubAuth.ts');
  const { getFirestoreDb } = await import('../durableMemory.ts');

  /** In-memory stand-in for the Firestore per-user config store. */
  function memoryStore() {
    const map = new Map<string, { enabled: boolean }>();
    return {
      map,
      async read(uid: string) { return map.get(uid) ?? null; },
      async write(uid: string, cfg: { enabled: boolean }) { map.set(uid, { ...cfg }); },
    };
  }

  /** Write a stored-token file exactly as githubAuth.ts stores one.
   * No pairing → the legacy file (data/github-token.enc.json); a
   * pairing → the per-pairing file (data/github-token-<id>.enc.json). */
  async function writeStoredTokenFile(token: string, pairingId?: string | null): Promise<void> {
    const key = deriveGitHubTokenKey(TEST_SERVER_TOKEN);
    assert.ok(key, 'deriveGitHubTokenKey must return a key for the test server token');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    const file = {
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
      meta: { source: 'oauth', login: 'test-user', createdAt: new Date().toISOString() },
    };
    const fileName = pairingId ? `github-token-${pairingId}.enc.json` : 'github-token.enc.json';
    await fs.writeFile(path.join(TMP_DIR, 'data', fileName), JSON.stringify(file, null, 2), { mode: 0o600 });
  }

  await check('def matches the slice-A contract shape', () => {
    const def = githubMcp.GITHUB_MCP_DEF;
    assert.equal(def.id, 'github');
    assert.equal(def.name, 'GitHub');
    assert.equal(def.transport, 'stdio');
    assert.equal(def.command, 'node');
    assert.equal(def.packageName, '@modelcontextprotocol/server-github');
    assert.equal(def.entry, 'dist/index.js');
    assert.deepEqual(def.env, [
      { name: 'GITHUB_PERSONAL_ACCESS_TOKEN', credentialField: 'githubToken', required: true },
    ], 'def env names the variable the server reads; the value is built per-user at spawn time');
    assert.equal(def.readOnly, false);
    assert.equal(def.requiresAuth, 'github-oauth');
    assert.equal(def.defaultEnabled, false);
    assert.equal(def.ownerOnly, true);
    assert.ok(typeof def.description === 'string' && def.description.length > 0, 'def needs a description');
    assert.ok(!def.entry.includes('npx'), 'def must never use npx');
  });

  await check('def entry point is the real server-github bin in node_modules (never npx)', () => {
    const entry = githubMcp.githubMcpEntryPoint();
    assert.ok(entry.endsWith('node_modules/@modelcontextprotocol/server-github/dist/index.js'), `entry point path unexpected: ${entry}`);
    assert.ok(fsSync.existsSync(entry), `entry point does not exist: ${entry}`);
    assert.ok(githubMcp.githubMcpEntryPointExists(), 'githubMcpEntryPointExists() must be true');
    assert.ok(!entry.includes('npx'), 'entry point must never use npx');
    const pkgPath = path.join(path.dirname(entry), '..', 'package.json');
    const pkg = JSON.parse(fsSync.readFileSync(pkgPath, 'utf-8')) as { name?: string; bin?: Record<string, string> };
    assert.equal(pkg.name, '@modelcontextprotocol/server-github');
    assert.equal(pkg.bin?.['mcp-server-github'], 'dist/index.js', 'package bin must point at dist/index.js');
  });

  await check('tool list is the 26 tools server-github 2025.4.8 exposes', () => {
    const expected = [
      'add_issue_comment', 'create_branch', 'create_issue', 'create_or_update_file',
      'create_pull_request', 'create_pull_request_review', 'create_repository',
      'fork_repository', 'get_file_contents', 'get_issue', 'get_pull_request',
      'get_pull_request_comments', 'get_pull_request_files', 'get_pull_request_reviews',
      'get_pull_request_status', 'list_commits', 'list_issues', 'list_pull_requests',
      'merge_pull_request', 'push_files', 'search_code', 'search_issues',
      'search_repositories', 'search_users', 'update_issue', 'update_pull_request_branch',
    ];
    assert.equal(githubMcp.GITHUB_MCP_TOOLS.length, 26, `expected 26 tools, got ${String(githubMcp.GITHUB_MCP_TOOLS.length)}`);
    assert.deepEqual([...githubMcp.GITHUB_MCP_TOOLS].sort(), [...expected].sort());
    const names = githubMcp.githubMcpToolNames();
    assert.equal(names.length, 26);
    assert.equal(new Set(names).size, 26, 'prefixed tool names must be unique');
    assert.ok(names.every((n: string) => n.startsWith('mcp_github_')), 'every tool must be mcp_github_*');
    assert.ok(githubMcp.isGitHubMcpTool('mcp_github_search_repositories'), 'isGitHubMcpTool must accept a GitHub tool');
    assert.ok(!githubMcp.isGitHubMcpTool('mcp_github_nope'), 'isGitHubMcpTool must reject an unknown GitHub-suffixed name');
    assert.ok(!githubMcp.isGitHubMcpTool('search_repositories'), 'isGitHubMcpTool must reject the unprefixed name');
    assert.ok(!githubMcp.isGitHubMcpTool('mcp_supabase_query'), 'isGitHubMcpTool must reject another server\'s tool');
  });

  await check('spawn env carries ONLY GITHUB_PERSONAL_ACCESS_TOKEN and refuses an empty token', () => {
    const env = githubMcp.buildGitHubMcpEnv(TEST_TOKEN);
    assert.deepEqual(env, { GITHUB_PERSONAL_ACCESS_TOKEN: TEST_TOKEN });
    assert.throws(() => githubMcp.buildGitHubMcpEnv(''), /without a token/);
  });

  // H3: repo allow-list — default-deny. A write to a listed repo is
  // allowed, anything else (unlisted, unnamed, or create_repository,
  // which names no existing repo) is refused. Reads are never gated.
  await check('H3: repo allow-list is default-deny at call time', () => {
    const allowed = ['owner/repo'];
    assert.equal(githubMcp.isGitHubWriteAllowed('create_issue', { owner: 'owner', repo: 'repo' }, allowed), true);
    assert.equal(githubMcp.isGitHubWriteAllowed('create_issue', { owner: 'Owner', repo: 'Repo' }, allowed), true, 'matching is case-insensitive');
    assert.equal(githubMcp.isGitHubWriteAllowed('create_issue', { owner: 'other', repo: 'repo' }, allowed), false);
    assert.equal(githubMcp.isGitHubWriteAllowed('create_issue', {}, allowed), false, 'a write with no target repo is refused');
    assert.equal(githubMcp.isGitHubWriteAllowed('create_issue', { owner: 'owner', repo: 'repo' }, []), false, 'an empty list denies every write');
    assert.equal(githubMcp.isGitHubWriteAllowed('create_repository', { name: 'new-repo' }, allowed), false, 'create_repository can never be allow-listed');
    // R2-P3-S21-L4: fork's owner/repo name the SOURCE; the
    // destination account/org was never allow-list checked, so
    // fork is always refused even for an allow-listed source.
    assert.equal(githubMcp.isGitHubWriteAllowed('fork_repository', { owner: 'owner', repo: 'repo' }, allowed), false, 'fork_repository always refused');
    assert.equal(githubMcp.isGitHubWriteAllowed('fork_repository', { owner: 'owner', repo: 'repo', organization: 'some-org' }, allowed), false, 'fork to an org always refused');
    assert.equal(githubMcp.GITHUB_MCP_WRITE_TOOLS_REQUIRING_REPO.includes('fork_repository'), false);
    assert.equal(githubMcp.isGitHubWriteAllowed('get_file_contents', { owner: 'anyone', repo: 'anything' }, []), true, 'read tools are never gated');
    assert.equal(githubMcp.isGitHubWriteTool('push_files'), true);
    assert.equal(githubMcp.isGitHubWriteTool('search_repositories'), false);
    assert.deepEqual(githubMcp.parseGitHubAllowedReposEnv('Owner/Repo, other/x, bad entry, owner/repo'), ['owner/repo', 'other/x']);
    assert.deepEqual(githubMcp.parseGitHubAllowedReposEnv(''), []);
  });

  await check('no token: resolver returns null without crashing', async () => {
    const resolved = await githubMcp.resolveGitHubMcpToken(null);
    assert.equal(resolved, null, 'with no stored token and no env token the resolver must return null, not throw');
  });

  await check('F8: with GITHUB_TOKEN set, resolveGitHubMcpToken(null) returns null and leaks nothing (incl. malformed pairing)', async () => {
    // A legacy stored token AND an env token are both live here — if
    // the resolver ever consulted getGitHubToken(null), one of them
    // would come back. Both must stay unreachable on the MCP path.
    // A truthy-but-malformed pairing is the same hole: getGitHubToken
    // treats it as legacy, so it must be refused by the resolver too.
    await writeStoredTokenFile(TEST_TOKEN);
    const prevEnvToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'test-env-token-that-must-never-leak';
    try {
      assert.equal(await githubMcp.resolveGitHubMcpToken(null), null, 'null pairing must resolve to null, not the legacy/env token');
      assert.equal(await githubMcp.resolveGitHubMcpToken(undefined), null, 'undefined pairing must resolve to null');
      assert.equal(await githubMcp.resolveGitHubMcpToken('not-a-pairing'), null, 'malformed pairing must resolve to null, not the legacy/env token');
    } finally {
      process.env.GITHUB_TOKEN = prevEnvToken;
      await fs.rm(path.join(TMP_DIR, 'data', 'github-token.enc.json'), { force: true });
    }
  });

  await check('per-user config round-trips through the store (Firestore shape: nexus_users/{uid}/mcp/github)', async () => {
    const store = memoryStore();
    assert.equal(await githubMcp.readGitHubMcpConfig(TEST_UID, store), null);
    await githubMcp.writeGitHubMcpConfig(TEST_UID, { enabled: true }, store);
    assert.deepEqual(await githubMcp.readGitHubMcpConfig(TEST_UID, store), { enabled: true });
    await githubMcp.writeGitHubMcpConfig(TEST_UID, { enabled: false }, store);
    assert.deepEqual(await githubMcp.readGitHubMcpConfig(TEST_UID, store), { enabled: false });
    assert.equal(await githubMcp.readGitHubMcpConfig(null, store), null, 'no uid reads as no config');
    if (!getFirestoreDb()) {
      await assert.rejects(
        githubMcp.writeGitHubMcpConfig(TEST_UID, { enabled: true }),
        /unavailable/,
        'with no Firestore the write must fail loudly instead of silently dropping the setting',
      );
    }
  });

  await check('real stored-token path: paired token resolves from the encrypted file and never logs it', async () => {
    await writeStoredTokenFile(TEST_TOKEN, TEST_PAIRING_ID);
    capturedOutput.length = 0;
    console.log = capture as typeof console.log;
    console.error = capture as typeof console.error;
    console.warn = capture as typeof console.warn;
    // Pass3 C10-L3: spawn resolution is VERIFIED — stub GitHub's
    // /user so the fake token verifies without a live call.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ login: 'test-user', avatar_url: '' }),
      { status: 200, headers: { 'content-type': 'application/json', 'x-oauth-scopes': 'repo' } },
    )) as typeof fetch;
    try {
      const resolved = await githubMcp.resolveGitHubMcpToken(TEST_PAIRING_ID);
      assert.ok(resolved, 'the stored token file must resolve');
      assert.equal(resolved.token, TEST_TOKEN);
      assert.equal(resolved.source, 'oauth');
    } finally {
      globalThis.fetch = realFetch;
      console.log = realLog;
      console.error = realError;
      console.warn = realWarn;
    }
    const leaked = capturedOutput.filter((line) => line.includes(TEST_TOKEN));
    assert.equal(leaked.length, 0, `token value appeared in console output: ${leaked.join(' | ')}`);
  });

  await check('a corrupt stored-token file is transient (C06-M4), not revocation', async () => {
    // Corrupt the PAIRED file (the legacy file is unreachable from the
    // MCP path since F3, so corrupting it would prove nothing here).
    await fs.writeFile(path.join(TMP_DIR, 'data', `github-token-${TEST_PAIRING_ID}.enc.json`), '{not json', 'utf-8');
    // C06-M4: a token-store read failure must NOT read as "not
    // connected" (that purged declarations / looked like revocation);
    // it throws the transient marker the registry stale-serves on.
    await assert.rejects(
      () => githubMcp.resolveGitHubMcpToken(TEST_PAIRING_ID),
      /temporarily unreachable/,
    );
  });
} finally {
  console.log = realLog;
  console.error = realError;
  console.warn = realWarn;
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`mcp-github: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`mcp-github: all ${String(checks)} checks passed`);
