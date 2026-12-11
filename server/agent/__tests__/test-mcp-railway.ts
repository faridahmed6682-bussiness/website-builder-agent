// Railway MCP server tests.
// Run: npx tsx server/agent/__tests__/test-mcp-railway.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers the contract the coordinator integrates against:
//  - the def is the LOCAL server (`railway mcp local` from
//    @railway/cli 5.77.2) — NOT the deprecated @railway/mcp-server
//    shim, NOT the hosted mcp.railway.com HTTP/OAuth server, NOT
//    the old community 30-tool server (which has raw_graphql);
//  - with NO credentials anywhere the server is DISABLED and boot/turn
//    are unaffected (the key test — Railway is optional);
//  - with stubbed credentials the real server process spawns and lists
//    its tools over stdio (dummy token only — tools/list needs no
//    network and no real Railway account);
//  - owner-scoping: signed-out / non-owner -> zero mcp_railway_* tools;
//  - no credential value appears in any log/error output;
//  - the stored API token is encrypted at rest (key-pool helpers);
//  - the destructive-tools list matches the installed CLI (live
//    tools/list) and the destructive gate refuses every destructive
//    call without an explicit user instruction in the turn — the gate
//    is executed for real, not asserted vacuously;
//  - the tool lists partition the live 47 exactly (destructive +
//    write + safe, no overlaps, no unknowns).
//
// No live services: an in-memory store stands in for Firestore, and
// the spawned server is the installed CLI only. When @railway/cli is
// NOT installed in this worktree (the coordinator adds the dep), the
// live checks run against RAILWAY_MCP_TEST_CLI (a railway binary
// path, e.g. /tmp/railway-cli-test/railway) when set, and otherwise
// record an honest skip — the not-configured path is asserted
// instead. The live checks never need a real token or account.

import assert from 'node:assert';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Fake Firebase uid (test fixture only — not a real account id).
const UID = 'firebase-uid-test-00000000000000000004';
const OTHER_UID = 'firebase-uid-test-00000000000000000005';

// Test-only encryption key (64 hex chars) — not a real secret.
process.env.KEY_POOL_ENCRYPTION_KEY = 'dd'.repeat(32);
// Start clean: no env credentials unless a check sets them.
delete process.env.RAILWAY_API_TOKEN;
delete process.env.MCP_RAILWAY_ENABLED;

type AnyRecord = Record<string, unknown>;

/** In-memory RailwayMcpConfigStore (same shape as the Firestore
 * store in servers/railway.ts, keyed by uid). */
class MemoryRailwayStore {
  readonly docs = new Map<string, AnyRecord>();
  async read(uid: string): Promise<AnyRecord | null> {
    const doc = this.docs.get(uid);
    return doc ? JSON.parse(JSON.stringify(doc)) : null;
  }
  async write(uid: string, doc: AnyRecord): Promise<void> {
    this.docs.set(uid, JSON.parse(JSON.stringify(doc)));
  }
}

const store = new MemoryRailwayStore();

const {
  RAILWAY_MCP_ID,
  RAILWAY_MCP_DEF,
  RAILWAY_CLI_VERSION,
  RAILWAY_CLI_PACKAGE,
  MCP_RAILWAY_TOOL_PREFIX,
  RAILWAY_MCP_TOOLS,
  RAILWAY_MCP_DESTRUCTIVE_TOOLS,
  RAILWAY_MCP_WRITE_TOOLS,
  RAILWAY_MCP_SAFE_TOOLS,
  isRailwayDestructiveTool,
  isRailwayWriteTool,
  isRailwaySafeTool,
  isRailwayMcpTool,
  railwayDestructiveGate,
  isRailwayDestructiveExplicitlyRequested,
  isRailwayDeployPathAllowed,
  isRailwayWriteEnabledForTurn,
  isRailwayWriteAllowed,
  resolveRailwayEntryPoint,
  resolveRailwayBinaryPath,
  railwayEntryPointExists,
  readRailwayMcpConfig,
  writeRailwayMcpConfig,
  railwayMcpEnabledByEnv,
  readRailwayEnvConfig,
  resolveRailwayConfigForTurn,
  isValidRailwayApiToken,
  railwayMcpState,
  buildRailwaySpawn,
  buildRailwaySpawnArgs,
  buildRailwaySpawnEnv,
  prefixRailwayToolName,
  scrubRailwaySecrets,
  RAILWAY_MCP_UI_NOTE,
} = await import('../../mcp/servers/railway.ts');

const { encryptSecretString, decryptSecretString } = await import('../userKeyPools.ts');

// Dummy credentials — fixtures only, never a real token.
const DUMMY_TOKEN = 'railway-dummy-api-token-for-tests-only-0001';
const OTHER_TOKEN = 'railway-dummy-api-token-for-tests-only-0002';

const failures: string[] = [];
let checks = 0;
// L2 (audit slice 29): checks that SKIP (live drift when the CLI is
// not installed) are recorded here and printed in the summary — a
// PASS with skips must not read as full coverage.
const skipped: string[] = [];

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function skip(note: string): void {
  skipped.push(note);
  console.log(`  (SKIP: ${note})`);
}

/** Minimal JSON-RPC-over-stdio client for the spawned MCP server. */
async function listToolsViaStdio(
  command: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ names: string[]; tools: AnyRecord[]; stderr: string }> {
  const child: ChildProcessWithoutNullStreams = spawn(command, args, {
    env: { ...process.env, ...env, RAILWAY_NO_TELEMETRY: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: os.tmpdir(),
  });
  let stdoutBuf = '';
  let stderr = '';
  let nextId = 0;
  const pending = new Map<number, (msg: AnyRecord) => void>();
  child.stdout.on('data', (d: Buffer) => {
    stdoutBuf += d.toString();
    let idx: number;
    while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as AnyRecord;
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          pending.get(msg.id)!(msg);
          pending.delete(msg.id);
        }
      } catch {
        // Non-JSON stdio line — ignore.
      }
    }
  });
  child.stderr.on('data', (d: Buffer) => {
    stderr += d.toString();
  });
  const send = (method: string, params: AnyRecord): Promise<AnyRecord> =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method}`));
        }
      }, timeoutMs);
    });
  try {
    const init = await send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-mcp-railway', version: '0.0.0' },
    });
    const serverInfo = (init.result as AnyRecord | undefined)?.serverInfo as AnyRecord | undefined;
    assert.ok(serverInfo, 'initialize must return serverInfo');
    assert.equal(serverInfo?.name, 'railway', 'the shipped server identifies as the Railway CLI');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const tools = await send('tools/list', {});
    const list = (tools.result as AnyRecord | undefined)?.tools;
    assert.ok(Array.isArray(list), 'tools/list must return a tools array');
    return {
      names: (list as Array<{ name: string }>).map((t) => t.name),
      tools: list as AnyRecord[],
      stderr,
    };
  } finally {
    child.kill();
  }
}

/** Call one tool on the live server (dummy token: auth calls fail
 * honestly, which is itself the assertion). */
async function callToolViaStdio(
  command: string,
  args: string[],
  env: Record<string, string>,
  toolName: string,
  timeoutMs: number,
): Promise<AnyRecord> {
  const child: ChildProcessWithoutNullStreams = spawn(command, args, {
    env: { ...process.env, ...env, RAILWAY_NO_TELEMETRY: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: os.tmpdir(),
  });
  let stdoutBuf = '';
  let nextId = 0;
  const pending = new Map<number, (msg: AnyRecord) => void>();
  child.stdout.on('data', (d: Buffer) => {
    stdoutBuf += d.toString();
    let idx: number;
    while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as AnyRecord;
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          pending.get(msg.id)!(msg);
          pending.delete(msg.id);
        }
      } catch {
        // Non-JSON stdio line — ignore.
      }
    }
  });
  child.stderr.on('data', () => {});
  const send = (method: string, params: AnyRecord): Promise<AnyRecord> =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method}`));
        }
      }, timeoutMs);
    });
  try {
    await send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-mcp-railway', version: '0.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return await send('tools/call', { name: toolName, arguments: {} });
  } finally {
    child.kill();
  }
}

/** How the live server is spawned in this run: the worktree node
 * entry when @railway/cli is installed, else the test CLI binary
 * override, else null (live checks skip honestly). */
function liveSpawnTarget(): { command: string; args: string[] } | null {
  const entry = resolveRailwayEntryPoint();
  if (entry) return { command: 'node', args: [entry, 'mcp', 'local'] };
  const cli = (process.env.RAILWAY_MCP_TEST_CLI || '').trim();
  if (cli && fs.existsSync(cli)) return { command: cli, args: ['mcp', 'local'] };
  return null;
}

async function main(): Promise<void> {
  try {
    await check('def: contract shape (local CLI server, stdio, node entry, owner-only)', () => {
      assert.equal(RAILWAY_MCP_ID, 'railway');
      assert.equal(RAILWAY_MCP_DEF.id, 'railway');
      assert.equal(RAILWAY_MCP_DEF.name, 'Railway');
      assert.equal(RAILWAY_MCP_DEF.transport, 'stdio');
      assert.equal(RAILWAY_MCP_DEF.command, 'node');
      // The shipped upstream is the Railway CLI package — NOT the
      // deprecated @railway/mcp-server shim and NOT a hosted HTTP
      // server. The entry is the package's node wrapper, which
      // exec's the downloaded platform binary (see module header).
      assert.equal(RAILWAY_MCP_DEF.packageName, '@railway/cli');
      assert.equal(RAILWAY_CLI_PACKAGE, '@railway/cli');
      assert.equal(RAILWAY_CLI_VERSION, '5.77.2');
      assert.equal(RAILWAY_MCP_DEF.entry, 'bin/railway.js');
      assert.deepEqual(RAILWAY_MCP_DEF.args, ['mcp', 'local']);
      assert.deepEqual(RAILWAY_MCP_DEF.env, [
        { name: 'RAILWAY_API_TOKEN', credentialField: 'apiToken', required: true },
      ]);
      assert.equal(RAILWAY_MCP_DEF.readOnly, false);
      assert.equal(RAILWAY_MCP_DEF.requiresAuth, 'railway');
      assert.equal(RAILWAY_MCP_DEF.defaultEnabled, false);
      assert.equal(RAILWAY_MCP_DEF.ownerOnly, true);
      assert.ok(!(RAILWAY_MCP_DEF.args ?? []).join(' ').includes('npx'), 'never npx');
      // The def carries no secret and names no project token.
      const defJson = JSON.stringify(RAILWAY_MCP_DEF);
      assert.ok(!defJson.includes('RAILWAY_TOKEN='));
      assert.ok(!defJson.includes(DUMMY_TOKEN));
    });

    await check('tool lists: 47 total, partition is exact (destructive + write + safe)', () => {
      assert.equal(RAILWAY_MCP_TOOLS.length, 47, 'the local server exposes 47 tools (live-verified)');
      assert.equal(RAILWAY_MCP_DESTRUCTIVE_TOOLS.length, 11);
      assert.equal(RAILWAY_MCP_WRITE_TOOLS.length, 15);
      assert.equal(RAILWAY_MCP_SAFE_TOOLS.length, 21);
      const all = new Set<string>(RAILWAY_MCP_TOOLS);
      assert.equal(all.size, 47, 'no duplicate tool names');
      const seen = new Set<string>();
      for (const list of [RAILWAY_MCP_DESTRUCTIVE_TOOLS, RAILWAY_MCP_WRITE_TOOLS, RAILWAY_MCP_SAFE_TOOLS]) {
        for (const name of list) {
          assert.ok(all.has(name), `${name} must be a real tool in RAILWAY_MCP_TOOLS`);
          assert.ok(!seen.has(name), `${name} must be in exactly one partition`);
          seen.add(name);
        }
      }
      assert.equal(seen.size, 47, 'destructive + write + safe must cover all 47 tools');
      // No raw_graphql escape hatch (the old community server's) —
      // that is what makes the destructive list complete.
      assert.equal(isRailwayMcpTool('raw_graphql'), false, 'the shipped server has no raw_graphql tool');
      // No project/environment delete in the local server.
      assert.equal(isRailwayMcpTool('delete_project'), false);
      assert.equal(isRailwayMcpTool('delete_environment'), false);
      // Spot checks on the classification.
      for (const name of ['remove_service', 'remove_volume', 'remove_bucket', 'delete_domain', 'remove_tcp_proxy', 'deploy', 'set_variables', 'scale_service', 'update_service', 'deploy_template', 'disconnect_service_source']) {
        assert.equal(isRailwayDestructiveTool(name), true, `${name} is destructive`);
        assert.equal(isRailwayWriteTool(name), true);
        assert.equal(isRailwaySafeTool(name), false);
      }
      for (const name of ['list_projects', 'list_services', 'get_logs', 'whoami', 'service_metrics', 'docs_search']) {
        assert.equal(isRailwaySafeTool(name), true, `${name} is safe`);
        assert.equal(isRailwayDestructiveTool(name), false);
        assert.equal(isRailwayWriteTool(name), false);
      }
      for (const name of ['create_project', 'create_service', 'create_volume', 'generate_domain']) {
        assert.equal(isRailwayWriteTool(name), true, `${name} is write-capable`);
        assert.equal(isRailwayDestructiveTool(name), false, `${name} is write but not destructive`);
      }
    });

    await check('entry point: absent here -> honest not-configured; present -> binary must exist', () => {
      const entry = resolveRailwayEntryPoint();
      if (!entry) {
        // @railway/cli is not installed in this worktree yet (the
        // coordinator adds the dep) — the honest state, not a
        // failure. The live checks below skip on the same basis.
        assert.equal(railwayEntryPointExists(), false);
        assert.deepEqual(buildRailwaySpawnArgs({ enabled: true, apiToken: DUMMY_TOKEN, readOnly: true, source: 'env' }), []);
        assert.equal(buildRailwaySpawn({ enabled: true, apiToken: DUMMY_TOKEN, readOnly: true, source: 'env' }), null);
        const state = railwayMcpState({ enabled: true, apiToken: DUMMY_TOKEN, readOnly: true, source: 'env' });
        assert.equal(state.status, 'not-configured');
        assert.ok(state.reason.includes('not installed'));
      } else {
        assert.ok(entry.endsWith('node_modules/@railway/cli/bin/railway.js'));
        assert.equal(railwayEntryPointExists(), true);
        const binary = resolveRailwayBinaryPath(entry);
        assert.ok(binary, 'the platform binary must sit next to the wrapper entry');
        assert.ok(fs.existsSync(binary!));
        const args = buildRailwaySpawnArgs({ enabled: true, apiToken: DUMMY_TOKEN, readOnly: true, source: 'env' });
        assert.deepEqual(args, [entry, 'mcp', 'local']);
      }
    });

    await check('no credentials: disabled + not-configured, boot/turn unaffected', async () => {
      delete process.env.RAILWAY_API_TOKEN;
      delete process.env.MCP_RAILWAY_ENABLED;
      assert.equal(await readRailwayMcpConfig(UID, store as never), null);
      assert.equal(await resolveRailwayConfigForTurn(UID, store as never), null);
      assert.deepEqual(readRailwayEnvConfig(), { enabled: false, readOnly: true, source: 'none' });
      const state = railwayMcpState(null);
      assert.equal(state.status, 'not-configured');
      assert.ok(state.reason.includes('not configured'), 'honest reason, no value');
      assert.equal(buildRailwaySpawn(null), null);
      assert.equal(buildRailwaySpawn({ enabled: true, readOnly: true, source: 'none' }), null);
      assert.ok(JSON.stringify(RAILWAY_MCP_DEF).length > 0);
    });

    await check('env defaults: token -> ready; token in env only, never argv', () => {
      process.env.RAILWAY_API_TOKEN = DUMMY_TOKEN;
      try {
        const envCfg = readRailwayEnvConfig();
        assert.equal(envCfg.enabled, true);
        assert.equal(envCfg.apiToken, DUMMY_TOKEN);
        assert.equal(envCfg.source, 'env');
        // With no entry point installed the state is not-configured;
        // with the package installed it is ready — assert the
        // branch that applies here.
        const state = railwayMcpState(envCfg);
        assert.ok(state.status === 'ready' || state.status === 'not-configured');
        if (!railwayEntryPointExists()) assert.equal(state.status, 'not-configured');
        const spec = buildRailwaySpawn(envCfg);
        if (railwayEntryPointExists()) {
          assert.ok(spec, 'spawn spec must exist with env credentials');
          assert.equal(spec!.command, 'node');
          assert.ok(spec!.args[0]!.endsWith('bin/railway.js'));
          assert.deepEqual(spec!.args.slice(1), ['mcp', 'local']);
          assert.equal(spec!.env.RAILWAY_API_TOKEN, DUMMY_TOKEN);
          assert.ok(!spec!.args.join(' ').includes(DUMMY_TOKEN), 'token must never appear on argv');
          assert.deepEqual(buildRailwaySpawnEnv(envCfg), { RAILWAY_API_TOKEN: DUMMY_TOKEN });
        } else {
          assert.equal(spec, null, 'no entry point installed -> no spawn spec');
        }
      } finally {
        delete process.env.RAILWAY_API_TOKEN;
      }
    });

    await check('config validation: missing/invalid token refused', async () => {
      // Invalid shapes are refused at write time and read as absent
      // from env — never a silent spawn that fails auth on every call.
      assert.equal(isValidRailwayApiToken(''), false, 'empty token invalid');
      assert.equal(isValidRailwayApiToken('   '), false, 'whitespace-only token invalid');
      assert.equal(isValidRailwayApiToken('short'), false, 'too-short token invalid');
      assert.equal(isValidRailwayApiToken('has space in it token'), false, 'token with spaces invalid');
      assert.equal(isValidRailwayApiToken(DUMMY_TOKEN), true);
      assert.equal(isValidRailwayApiToken(null), false);
      assert.equal(isValidRailwayApiToken(123), false);
      await assert.rejects(() =>
        writeRailwayMcpConfig(UID, { enabled: true, apiToken: 'short' }, store as never),
      );
      await assert.rejects(() =>
        writeRailwayMcpConfig(UID, { enabled: true, apiToken: 'has space token' }, store as never),
      );
      await assert.rejects(() => writeRailwayMcpConfig(null, { enabled: true }, store as never));
      // An invalid env token reads as absent (not as a config).
      process.env.RAILWAY_API_TOKEN = 'short';
      try {
        assert.deepEqual(readRailwayEnvConfig(), { enabled: false, readOnly: true, source: 'none' });
        assert.equal(await resolveRailwayConfigForTurn(UID, store as never), null);
      } finally {
        delete process.env.RAILWAY_API_TOKEN;
      }
      // A project token is not a different shape — but the UI note
      // and module docs forbid entering one; the token kind is a
      // user instruction, enforced by documentation, not by shape.
      assert.ok(RAILWAY_MCP_UI_NOTE.includes('Do NOT use a project token'));
      assert.ok(RAILWAY_MCP_UI_NOTE.includes('railway.com/account/tokens'));
    });

    await check('per-user config: write/read round-trips, token encrypted at rest', async () => {
      await writeRailwayMcpConfig(UID, { enabled: true, apiToken: DUMMY_TOKEN }, store as never);
      const stored = store.docs.get(UID) as AnyRecord | undefined;
      assert.ok(stored, 'doc lands in the per-user mcp/railway store');
      assert.equal(stored!.ownerUid, UID);
      assert.equal(stored!.serverId, 'railway');
      assert.equal(stored!.enabled, true);
      const rawJson = JSON.stringify(stored);
      assert.ok(!rawJson.includes(DUMMY_TOKEN), 'plaintext token must never be stored');
      const creds = stored!.credentials as AnyRecord;
      assert.ok(creds && typeof creds.apiToken === 'string', 'token stored as encrypted string');
      const parsed = JSON.parse(creds.apiToken as string) as AnyRecord;
      assert.ok(typeof parsed.iv === 'string' && typeof parsed.tag === 'string' && typeof parsed.data === 'string');
      const read = await readRailwayMcpConfig(UID, store as never);
      assert.ok(read);
      assert.equal(read!.enabled, true);
      assert.equal(read!.apiToken, DUMMY_TOKEN);
      assert.equal(read!.source, 'user-config');
      const resolved = await resolveRailwayConfigForTurn(UID, store as never);
      assert.equal(resolved!.apiToken, DUMMY_TOKEN);
      // Encryption helpers round-trip (same key-pool helpers as the
      // other slices).
      const enc = await encryptSecretString(DUMMY_TOKEN);
      assert.ok(!enc.includes(DUMMY_TOKEN));
      assert.equal(await decryptSecretString(enc), DUMMY_TOKEN);
      assert.equal(await decryptSecretString('not-json'), null);
    });

    await check('H3: non-destructive writes need an explicit opt-in (read-only by default)', async () => {
      // Pure gate: reads + destructive tools pass through here
      // (destructive tools are gated separately by the explicit-ask
      // matcher); non-destructive writes need a writable config.
      const readOnlyCfg = { enabled: true, apiToken: DUMMY_TOKEN, readOnly: true, source: 'user-config' as const };
      const writableCfg = { enabled: true, apiToken: DUMMY_TOKEN, readOnly: false, source: 'user-config' as const };
      for (const tool of RAILWAY_MCP_SAFE_TOOLS) {
        assert.equal(isRailwayWriteAllowed(tool, readOnlyCfg), true, `read ${tool} must pass in read-only mode`);
      }
      for (const tool of RAILWAY_MCP_DESTRUCTIVE_TOOLS) {
        assert.equal(isRailwayWriteAllowed(tool, readOnlyCfg), true, `destructive ${tool} passes this gate (explicit-ask gate is separate)`);
      }
      for (const tool of RAILWAY_MCP_WRITE_TOOLS) {
        assert.equal(isRailwayWriteAllowed(tool, readOnlyCfg), false, `write ${tool} must be refused while read-only`);
        assert.equal(isRailwayWriteAllowed(tool, writableCfg), true, `write ${tool} must pass when opted in`);
        assert.equal(isRailwayWriteAllowed(tool, null), false, `write ${tool} needs a config to pass`);
      }
      // Resolver: writes off until the owner opts in via the doc.
      assert.equal(await isRailwayWriteEnabledForTurn(UID, store as never), false, 'writes off until opted in');
      await writeRailwayMcpConfig(UID, { enabled: true, apiToken: DUMMY_TOKEN, writeEnabled: true }, store as never);
      assert.equal(await isRailwayWriteEnabledForTurn(UID, store as never), true, 'writeEnabled opt-in allows writes');
      // A token-only save preserves the opt-in.
      await writeRailwayMcpConfig(UID, { enabled: true, apiToken: DUMMY_TOKEN }, store as never);
      assert.equal(await isRailwayWriteEnabledForTurn(UID, store as never), true, 'token-only save must not switch writes off');
      await writeRailwayMcpConfig(UID, { enabled: true, apiToken: DUMMY_TOKEN, writeEnabled: false }, store as never);
      assert.equal(await isRailwayWriteEnabledForTurn(UID, store as never), false, 'opt-out switches writes off again');
    });

    await check('per-user config: disabled doc beats env defaults', async () => {
      process.env.RAILWAY_API_TOKEN = OTHER_TOKEN;
      try {
        await writeRailwayMcpConfig(UID, { enabled: false, apiToken: DUMMY_TOKEN }, store as never);
        const resolved = await resolveRailwayConfigForTurn(UID, store as never);
        assert.ok(resolved);
        assert.equal(resolved!.enabled, false);
        assert.equal(railwayMcpState(resolved).status, 'disabled');
        assert.equal(buildRailwaySpawn(resolved), null);
      } finally {
        delete process.env.RAILWAY_API_TOKEN;
        // Restore the enabled config for later checks.
        await writeRailwayMcpConfig(UID, { enabled: true, apiToken: DUMMY_TOKEN }, store as never);
      }
    });

    await check('per-user config: enabled doc without token falls through to env token', async () => {
      // A doc with no stored token: enabled, but the token comes
      // from env. (Write with no apiToken keeps any stored token, so
      // use a fresh uid for a genuinely token-less doc.)
      const freshUid = `${UID}-notoken`;
      await writeRailwayMcpConfig(freshUid, { enabled: true }, store as never);
      process.env.RAILWAY_API_TOKEN = OTHER_TOKEN;
      try {
        const read = await readRailwayMcpConfig(freshUid, store as never);
        assert.ok(read);
        assert.equal(read!.apiToken, undefined);
        const resolved = await resolveRailwayConfigForTurn(freshUid, store as never);
        assert.ok(resolved);
        assert.equal(resolved!.apiToken, OTHER_TOKEN, 'token falls through to env');
        assert.equal(resolved!.source, 'env');
      } finally {
        delete process.env.RAILWAY_API_TOKEN;
      }
    });

    await check('per-user config: ownerUid mismatch fails closed (R2-P3-L3)', async () => {
      assert.equal(await readRailwayMcpConfig(OTHER_UID, store as never), null);
      assert.equal(await resolveRailwayConfigForTurn(OTHER_UID, store as never), null);
      // A doc planted under the other uid but stamped with this
      // uid's ownerUid is tampered — it must fail CLOSED (disabled
      // sentinel, no env fall-through), never serve the other
      // user's config and never read as absent.
      store.docs.set(OTHER_UID, {
        ownerUid: UID,
        serverId: 'railway',
        schemaVersion: 1,
        enabled: true,
        updatedAtMs: Date.now(),
      });
      const tampered = await readRailwayMcpConfig(OTHER_UID, store as never);
      assert.equal(tampered?.configError, true);
      assert.equal(tampered?.enabled, false);
      assert.equal(tampered?.apiToken, undefined);
      const tamperedResolved = await resolveRailwayConfigForTurn(OTHER_UID, store as never);
      assert.equal(tamperedResolved?.configError, true);
      assert.equal(tamperedResolved?.apiToken, undefined);
      store.docs.delete(OTHER_UID);
      assert.equal((await readRailwayMcpConfig(UID, store as never))?.apiToken, DUMMY_TOKEN);
    });

    await check('null uid resolves to null even with env credentials', async () => {
      process.env.RAILWAY_API_TOKEN = DUMMY_TOKEN;
      try {
        assert.equal(await resolveRailwayConfigForTurn(null, store as never), null);
        assert.equal(await readRailwayMcpConfig(null, store as never), null);
      } finally {
        delete process.env.RAILWAY_API_TOKEN;
      }
    });

    // Owner gating REMOVED (audit slice 21, L6): the per-server owner
    // gate (isRailwayMcpAllowedForTurn / railwayToolNamesForTurn) was
    // dead code in production — turn scoping lives in
    // server/mcp/tools.ts, covered by test-mcp-client.ts. Only the
    // prefix helper remains here.
    await check('tool naming: prefix helper namespaces raw tool names', () => {
      assert.equal(prefixRailwayToolName('list_projects'), `${MCP_RAILWAY_TOOL_PREFIX}list_projects`);
    });

    await check('no credential in logs: scrubber removes token and env assignment', () => {
      const dirty = `spawn failed env RAILWAY_API_TOKEN=${DUMMY_TOKEN} token ${DUMMY_TOKEN} rest`;
      const clean = scrubRailwaySecrets(dirty, [DUMMY_TOKEN]);
      assert.ok(!clean.includes(DUMMY_TOKEN), 'token value must not survive scrubbing');
      assert.ok(clean.includes('[redacted]'));
      assert.ok(clean.includes('spawn failed env'), 'non-secret text preserved');
      assert.equal(scrubRailwaySecrets('nothing secret here', [DUMMY_TOKEN]), 'nothing secret here');
      assert.ok(!scrubRailwaySecrets(`x RAILWAY_API_TOKEN=${DUMMY_TOKEN} y`, []).includes(DUMMY_TOKEN));
    });

    // The destructive gate, executed for real: every destructive tool
    // without an explicit user instruction in the turn is refused;
    // the same call with the instruction is allowed; safe tools are
    // never gated; unknown names fail closed.
    await check('DESTRUCTIVE GUARD: destructive call without explicit user instruction is refused (real gate)', () => {
      for (const tool of RAILWAY_MCP_DESTRUCTIVE_TOOLS) {
        const refused = railwayDestructiveGate({ toolName: tool, userExplicitlyRequested: false });
        assert.equal(refused.allowed, false, `${tool} without explicit instruction must be refused`);
        assert.ok(refused.reason.includes(tool), 'refusal names the tool');
        assert.ok(refused.reason.includes('destructive'), 'refusal says why');
        const allowed = railwayDestructiveGate({ toolName: tool, userExplicitlyRequested: true });
        assert.equal(allowed.allowed, true, `${tool} with explicit instruction must be allowed`);
      }
      for (const tool of RAILWAY_MCP_SAFE_TOOLS) {
        const res = railwayDestructiveGate({ toolName: tool, userExplicitlyRequested: false });
        assert.equal(res.allowed, true, `safe tool ${tool} must not be gated`);
      }
      for (const tool of RAILWAY_MCP_WRITE_TOOLS) {
        const res = railwayDestructiveGate({ toolName: tool, userExplicitlyRequested: false });
        assert.equal(res.allowed, true, `non-destructive write tool ${tool} is not gated here`);
      }
      // Unknown / empty names fail closed — a future CLI tool that
      // is not in the lists yet must never slip past as "safe".
      assert.equal(railwayDestructiveGate({ toolName: 'raw_graphql', userExplicitlyRequested: false }).allowed, false);
      assert.equal(railwayDestructiveGate({ toolName: 'raw_graphql', userExplicitlyRequested: true }).allowed, false, 'an unknown tool is refused even with an explicit instruction');
      assert.equal(railwayDestructiveGate({ toolName: 'delete_project', userExplicitlyRequested: true }).allowed, false);
      assert.equal(railwayDestructiveGate({ toolName: '', userExplicitlyRequested: true }).allowed, false);
      assert.equal(railwayDestructiveGate({ toolName: '   ', userExplicitlyRequested: false }).allowed, false);
    });

    // Live drift checks: the lists must match the installed CLI. They
    // run when the node entry exists in this worktree OR when
    // RAILWAY_MCP_TEST_CLI points at a railway binary; otherwise
    // they record an honest skip (the not-configured path above is
    // the assertion for this worktree state).
    const live = liveSpawnTarget();
    await check('LIVE: real server spawns and lists exactly the 47 tools (dummy token)', async () => {
      if (!live) {
        assert.equal(railwayEntryPointExists(), false, 'skip is only honest when the package is absent');
        assert.strictEqual((process.env.RAILWAY_MCP_TEST_CLI || '').trim(), '', 'skip is only honest when no test CLI is configured (a set-but-missing RAILWAY_MCP_TEST_CLI must fail, not skip)');
        skip('LIVE tool listing: @railway/cli not installed and no test CLI configured');
        return;
      }
      // Generous timeout: cold-starting the CLI took ~6s in probes.
      const { names, tools, stderr } = await listToolsViaStdio(live.command, live.args, { RAILWAY_API_TOKEN: DUMMY_TOKEN }, 60000);
      assert.equal(names.length, 47, `live server must list 47 tools, got ${names.length}`);
      assert.deepEqual([...names].sort(), [...RAILWAY_MCP_TOOLS].sort(), 'live tool list must match RAILWAY_MCP_TOOLS exactly');
      assert.ok(!stderr.includes(DUMMY_TOKEN), 'server stderr must never contain the token');
      // The registry prefix is applied by the coordinator, not the
      // server: the raw names are unprefixed, the prefixed form
      // gates cleanly.
      const prefixed = names.map(prefixRailwayToolName);
      assert.equal(prefixed.length, names.length);
      assert.ok(prefixed.every((n) => n.startsWith(MCP_RAILWAY_TOOL_PREFIX)), 'every prefixed name must carry the prefix');
      // Destructive tools carry NO `confirm` input in the live
      // 5.77.2 schemas — the site's call-time gate is the only
      // backstop, so this pins that fact.
      for (const tool of tools) {
        const props = ((tool.inputSchema as AnyRecord | undefined)?.properties ?? {}) as AnyRecord;
        assert.ok(!('confirm' in props), `live tool ${tool.name} must not gain a confirm param unnoticed`);
      }
    });

    await check('LIVE: whoami with a dummy token fails honestly on auth (token path is used)', async () => {
      if (!live) {
        // Same skip basis as the listing check — and it must be the
        // SAME basis: the package absent and no test-CLI override
        // configured. A RAILWAY_MCP_TEST_CLI pointing at a missing
        // file is a misconfiguration, not a skip reason.
        assert.equal(railwayEntryPointExists(), false, 'skip is only honest when the package is absent');
        assert.strictEqual((process.env.RAILWAY_MCP_TEST_CLI || '').trim(), '', 'skip is only honest when no test CLI is configured (a set-but-missing RAILWAY_MCP_TEST_CLI must fail, not skip)');
        skip('LIVE whoami: @railway/cli not installed and no test CLI configured');
        return;
      }
      const res = await callToolViaStdio(live.command, live.args, { RAILWAY_API_TOKEN: DUMMY_TOKEN }, 'whoami', 60000);
      const text = JSON.stringify(res);
      assert.ok(!text.includes(DUMMY_TOKEN), 'the auth error must never echo the token');
      // The server answers the call with an auth error (or an
      // isError result) instead of crashing or hanging — the token
      // reached the API layer and was rejected as invalid.
      const asError = (res.error as AnyRecord | undefined)?.message as string | undefined;
      const content = (res.result as AnyRecord | undefined)?.content as Array<AnyRecord> | undefined;
      const contentText = (content ?? []).map((c) => String(c.text ?? '')).join(' ');
      const combined = `${asError ?? ''} ${contentText}`;
      assert.ok(
        /not authenticated|unauthorized|RAILWAY_API_TOKEN/i.test(combined),
        `whoami with a dummy token must fail on auth, got: ${combined.slice(0, 300)}`,
      );
    });

    await check('LIVE: node-wrapper mechanism (bin/railway.js exec pattern) carries MCP stdio', async () => {
      // The @railway/cli npm bin is a Node script that execFileSync's
      // the platform binary with stdio:'inherit'. This pins that
      // mechanism with an equivalent wrapper written here (no
      // package files are executed) — only when a test CLI binary
      // is available.
      const cli = (process.env.RAILWAY_MCP_TEST_CLI || '').trim();
      if (!cli) {
        skip('LIVE node-wrapper: no RAILWAY_MCP_TEST_CLI configured');
        return;
      }
      assert.ok(fs.existsSync(cli), `RAILWAY_MCP_TEST_CLI points at a missing file: ${cli} — fix the override instead of skipping`);
      const wrapperPath = path.join(os.tmpdir(), `railway-wrapper-test-${process.pid}.mjs`);
      fs.writeFileSync(
        wrapperPath,
        `import { execFileSync } from 'node:child_process';\n`
        + `execFileSync(${JSON.stringify(cli)}, process.argv.slice(2), { stdio: 'inherit' });\n`,
      );
      try {
        const { names } = await listToolsViaStdio('node', [wrapperPath, 'mcp', 'local'], { RAILWAY_API_TOKEN: DUMMY_TOKEN }, 60000);
        assert.equal(names.length, 47, 'the node-wrapper spawn must list all 47 tools');
        assert.deepEqual([...names].sort(), [...RAILWAY_MCP_TOOLS].sort());
      } finally {
        try { fs.unlinkSync(wrapperPath); } catch { /* already gone */ }
      }
    });

    await check('matcher: explicit ask is per-tool, negations and questions do not count', () => {
      // Positives — the user's own words ask for that exact action.
      // Tool names are the real destructive tools (remove_service,
      // scale_service, remove_volume, deploy — there is no
      // delete_service / remove_environment / scale_replicas).
      assert.equal(isRailwayDestructiveExplicitlyRequested('please delete the service', 'remove_service'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('remove the service', 'remove_service'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('scale the service to 0 replicas', 'scale_service'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('deploy my app to railway', 'deploy'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('delete the service and remove the volume', 'remove_volume'), true, 'the volume ask inside the message counts for the volume tool');
      assert.equal(isRailwayDestructiveExplicitlyRequested('delete the service', 'remove_volume'), false, 'an ask for a different tool does not count');
      // Negations — "do not" / "don't" / "never" must never arm the gate.
      assert.equal(isRailwayDestructiveExplicitlyRequested('do not delete the service', 'remove_service'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested("don't remove the volume", 'remove_volume'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('never delete anything', 'remove_service'), false);
      // Questions are not instructions.
      assert.equal(isRailwayDestructiveExplicitlyRequested('should I delete the service?', 'remove_service'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('should we remove the volume?', 'remove_volume'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('The build is broken. Should I delete the service?', 'remove_service'), false);
      // Past tense / reporting is not an ask.
      assert.equal(isRailwayDestructiveExplicitlyRequested('the service was deleted yesterday', 'remove_service'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('the volume was removed', 'remove_volume'), false);
      // Unrelated reads never match.
      assert.equal(isRailwayDestructiveExplicitlyRequested('list my services', 'remove_service'), false);
      // R2-P2-S21-L4: polite requests arm; bare mentions do not;
      // Bengali asks arm; Bengali negation refuses.
      assert.equal(isRailwayDestructiveExplicitlyRequested('can you delete the service?', 'remove_service'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('could you please remove the volume?', 'remove_volume'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('why did the deploy fail, just check logs', 'deploy'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('never mind, deploy it', 'deploy'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('show me the scale of it', 'scale_service'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('সার্ভিসটা ডিলিট করো', 'remove_service'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('অ্যাপটা ডিপ্লয় করে দাও', 'deploy'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('সার্ভিসটা স্কেল করো', 'scale_service'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('সার্ভিসটা ডিলিট করো না', 'remove_service'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('ভলিউমটা মুছে ফেলো', 'remove_volume'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('সার্ভিসটা ডিলিট করো', 'remove_volume'), false, 'Bengali ask for a different tool does not count');
      assert.equal(isRailwayDestructiveExplicitlyRequested('show me the logs', 'deploy'), false);
      // R2-P3-S21-L2: mentions/questions/reports never arm, for ANY
      // destructive tool; a separate imperative clause still does.
      assert.equal(isRailwayDestructiveExplicitlyRequested('how does delete service work in Railway? just checking logs', 'remove_service'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('how to delete the service', 'remove_service'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('what happens if I delete the volume?', 'remove_volume'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('the build broke and deploy failed yesterday, check the logs', 'deploy'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('the delete service button is not working', 'remove_service'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('check the logs, then delete the service', 'remove_service'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('please set the env variables', 'set_variables'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('how do I set the env variables?', 'set_variables'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('disconnect the source', 'disconnect_service_source'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('সার্ভিসটা ডিলিট করা উচিত?', 'remove_service'), false, 'Bengali should-question must not arm');
      assert.equal(isRailwayDestructiveExplicitlyRequested('ডিপ্লয় করলে কী হবে?', 'deploy'), false, 'Bengali what-if must not arm');
      assert.equal(isRailwayDestructiveExplicitlyRequested('সার্ভিসটা কীভাবে ডিলিট করবো?', 'remove_service'), false, 'Bengali how-to must not arm');
      assert.equal(isRailwayDestructiveExplicitlyRequested('ডোমেইনটা ডিলিট করে দাও', 'delete_domain'), true);
      assert.equal(isRailwayDestructiveExplicitlyRequested('ভ্যারিয়েবলগুলো সেট করো', 'set_variables'), true);
      // Unknown tools and missing messages fail closed.
      assert.equal(isRailwayDestructiveExplicitlyRequested('delete the service', 'raw_graphql'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested(null, 'remove_service'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested(undefined, 'remove_service'), false);
      assert.equal(isRailwayDestructiveExplicitlyRequested('', 'remove_service'), false);
    });

    await check('deploy path: only inside this turn\'s own project directory', () => {
      const sessionId = 'test-session-123';
      const sessionDir = path.join(process.cwd(), 'projects', sessionId);
      // The helper resolves symlinks with realpathSync, so the
      // session dir (and subdir) must exist on disk for the positive
      // cases — create them, remove them after.
      fs.mkdirSync(path.join(sessionDir, 'subdir'), { recursive: true });
      try {
        assert.equal(isRailwayDeployPathAllowed(sessionDir, sessionId), true, 'the session dir itself is allowed');
        assert.equal(isRailwayDeployPathAllowed(path.join(sessionDir, 'subdir'), sessionId), true, 'a subdir is allowed');
        assert.equal(isRailwayDeployPathAllowed(undefined, sessionId), false, 'missing path is refused');
        assert.equal(isRailwayDeployPathAllowed('', sessionId), false, 'empty path is refused');
        assert.equal(isRailwayDeployPathAllowed('.', sessionId), false, 'the repo root is not the session dir');
        assert.equal(isRailwayDeployPathAllowed('/etc/passwd', sessionId), false, 'absolute paths outside are refused');
        assert.equal(isRailwayDeployPathAllowed('/tmp', sessionId), false);
        assert.equal(isRailwayDeployPathAllowed('../other-session', sessionId), false, 'a sibling session is refused');
        assert.equal(isRailwayDeployPathAllowed(path.join(sessionDir, '..', 'other-session'), sessionId), false, '.. escape is refused');
        assert.equal(isRailwayDeployPathAllowed(path.join(sessionDir, '..', '..', 'etc'), sessionId), false);
        assert.equal(isRailwayDeployPathAllowed(sessionDir, null), false, 'no session means no path is allowed');
        assert.equal(isRailwayDeployPathAllowed(sessionDir, undefined), false);
        assert.equal(isRailwayDeployPathAllowed(sessionDir, '../escape'), false, 'an unsafe session id is refused');
      } finally {
        fs.rmSync(sessionDir, { recursive: true, force: true });
      }
    });
  } finally {
    delete process.env.RAILWAY_API_TOKEN;
    delete process.env.MCP_RAILWAY_ENABLED;
  }

  if (failures.length > 0) {
    console.error(`\ntest-mcp-railway: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-mcp-railway: ${String(checks)}/${String(checks)} checks passed`);
  if (skipped.length > 0) {
    console.log(`${String(skipped.length)} skipped (live drift not verified in this run — see SKIP lines above):`);
    for (const note of skipped) console.log(`  - ${note}`);
  }
}

await main();
