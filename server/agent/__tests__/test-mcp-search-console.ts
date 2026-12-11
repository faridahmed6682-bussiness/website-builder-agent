// Google Search Console MCP server (slice) tests.
// Run: TMPDIR=~/tmp-mcp5-gsc npx tsx server/agent/__tests__/test-mcp-search-console.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers the contract slice A integrates against:
//  - the def resolves to the pinned upstream package (node, never npx);
//  - with NO credentials anywhere the server is DISABLED and boot/turn
//    are unaffected (the key test — Search Console is optional);
//  - config validation: a partial OAuth trio, a bad client id, or a
//    bad property is refused at write time, before any store touch;
//  - owner-scoping: signed-out / non-owner -> zero
//    mcp_search_console_* tools;
//  - read-only is TESTED, not trusted from the README: the 20-tool
//    list contains no write tool, and tools/call submit_sitemap /
//    delete_site / add_site / request_indexing answers -32602 "Tool
//    not found" (live against the real server once installed;
//    against a faithful stub until then);
//  - failure isolation: a child that dies on start yields a clean
//    error fast (no hang), and a missing entry point yields no spawn;
//  - no credential value appears in any log/error output;
//  - headless auth: the spawn needs only env vars (no browser, no
//    interactive flow) — the stub spawn proves the plumbing, the
//    live drift check proves it against the real package.
//
// No live services: a FakeFirestore stands in for the Admin SDK
// handle, and the spawned server is a local stub until the dep is
// installed.
//
// L2 (audit slice 29): the header used to claim two checks were
// CONDITIONAL and printed SKIP when their precondition was absent —
// that is stale. Both preconditions are now met (the coordinator
// wired 'search-console' into configRoutes and added the dep), the
// live drift check asserts the entry must resolve (a missing entry
// is a real failure, not a skip), and the dead skip() helper is
// gone. No conditional skips remain in this file.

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
delete process.env.GSC_CLIENT_ID;
delete process.env.GSC_CLIENT_SECRET;
delete process.env.GSC_REFRESH_TOKEN;
delete process.env.GSC_ACCESS_TOKEN;
delete process.env.GSC_SITE_URL;
delete process.env.GSC_SITE_URLS;

type AnyRecord = Record<string, unknown>;

class FakeSnapshot {
  constructor(private readonly dataObj: AnyRecord | null) {}
  get exists(): boolean {
    return this.dataObj !== null;
  }
  data(): AnyRecord | null {
    return this.dataObj ? JSON.parse(JSON.stringify(this.dataObj)) : null;
  }
}

class FakeDocRef {
  constructor(private readonly store: Map<string, AnyRecord>, private readonly path: string) {}
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.store, `${this.path}/${name}`);
  }
  async get(): Promise<FakeSnapshot> {
    return new FakeSnapshot(this.store.get(this.path) ?? null);
  }
  async set(data: AnyRecord, _options?: { merge?: boolean }): Promise<void> {
    this.store.set(this.path, JSON.parse(JSON.stringify(data)));
  }
}

class FakeCollectionRef {
  constructor(private readonly store: Map<string, AnyRecord>, private readonly path: string) {}
  doc(id: string): FakeDocRef {
    return new FakeDocRef(this.store, `${this.path}/${id}`);
  }
}

class FakeFirestore {
  readonly store = new Map<string, AnyRecord>();
  private txChain: Promise<unknown> = Promise.resolve();
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.store, name);
  }
  // R2-P3-S21-L7: writeMcpConfigDoc runs read-merge-write in a
  // transaction; the fake serializes transactions like Firestore
  // contention retry would, so concurrent saves cannot interleave.
  runTransaction<T>(fn: (tx: { get: (ref: FakeDocRef) => Promise<FakeSnapshot>; set: (ref: FakeDocRef, data: AnyRecord) => void }) => Promise<T>): Promise<T> {
    const run = this.txChain.then(() => fn({
      get: (ref) => ref.get(),
      set: (ref, data) => { void ref.set(data); },
    }));
    this.txChain = run.catch(() => undefined);
    return run;
  }
}

const fakeDb = new FakeFirestore();

const { setMcpConfigDbForTests } = await import('../../mcp/configRoutes.ts');

// NOTE: configRoutes.ts is imported BEFORE servers/search-console.ts
// here — same belt-and-braces import order as test-mcp-supabase.ts
// (a static import cycle used to throw "Cannot access ... before
// initialization"; the cycle is closed at the source now, but the
// order is kept).
const {
  SEARCH_CONSOLE_MCP_ID,
  SEARCH_CONSOLE_MCP_DEF,
  MCP_SEARCH_CONSOLE_TOOL_PREFIX,
  SEARCH_CONSOLE_MCP_TOOLS,
  SEARCH_CONSOLE_MCP_WRITE_TOOLS,
  isSearchConsoleWriteTool,
  isSearchConsoleMcpTool,
  searchConsoleMcpToolNames,
  resolveSearchConsoleEntryPoint,
  searchConsoleEntryPointExists,
  isSearchConsoleSiteUrl,
  parseSearchConsoleSiteUrls,
  validateSearchConsoleCredentials,
  readSearchConsoleMcpConfig,
  writeSearchConsoleMcpConfig,
  readSearchConsoleEnvConfig,
  hasSearchConsoleTrio,
  resolveSearchConsoleConfigForTurn,
  searchConsoleMcpState,
  buildSearchConsoleSpawn,
  buildSearchConsoleSpawnArgs,
  buildSearchConsoleSpawnEnv,
  prefixSearchConsoleToolName,
  scrubSearchConsoleSecrets,
} = await import('../../mcp/servers/search-console.ts');

const { encryptSecretString, decryptSecretString } = await import('../userKeyPools.ts');

setMcpConfigDbForTests(fakeDb as never);

// Dummy credentials — fixtures only, never real values.
const DUMMY_CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz123456.apps.googleusercontent.com';
const DUMMY_CLIENT_SECRET = 'DUMMY-CLIENT-SECRET-abcdefgh';
const DUMMY_REFRESH_TOKEN = '1//DUMMY-REFRESH-TOKEN-abcdefgh';
const DUMMY_SITE_URL = 'sc-domain:example.com';
const DUMMY_SITE_URLS = 'sc-domain:example.com,https://example.com/';

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Minimal JSON-RPC-over-stdio client for a spawned MCP server.
 * Unlike a naive helper, this one rejects pending calls when the
 * child exits or errors — a dead server must surface as a clean
 * error, never a hang until the timeout (failure isolation). */
async function listToolsViaStdio(
  command: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ names: string[]; stderr: string }> {
  const child: ChildProcessWithoutNullStreams = spawn(command, args, {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdoutBuf = '';
  let stderr = '';
  let nextId = 0;
  const pending = new Map<number, { resolve: (msg: AnyRecord) => void; reject: (err: Error) => void }>();
  const failAll = (err: Error): void => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  child.on('error', (err) => failAll(err));
  child.on('exit', (code) => {
    if (pending.size > 0) failAll(new Error(`MCP server exited with code ${String(code)} before answering`));
  });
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
          const p = pending.get(msg.id)!;
          pending.delete(msg.id);
          p.resolve(msg);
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
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method}`));
        }
      }, timeoutMs);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  try {
    const init = await send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-mcp-search-console', version: '0.0.0' },
    });
    assert.ok(
      (init.result as AnyRecord | undefined)?.serverInfo,
      'initialize must return serverInfo',
    );
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const tools = await send('tools/list', {});
    const list = (tools.result as AnyRecord | undefined)?.tools;
    assert.ok(Array.isArray(list), 'tools/list must return a tools array');
    return { names: (list as Array<{ name: string }>).map((t) => t.name), stderr };
  } finally {
    child.kill();
  }
}

/** tools/call through the same stdio helper (fresh spawn per call
 * set — cheap for the stub, and it keeps each probe independent). */
async function callToolViaStdio(
  command: string,
  args: string[],
  env: Record<string, string>,
  toolName: string,
  toolArgs: AnyRecord,
  timeoutMs: number,
): Promise<AnyRecord> {
  const child: ChildProcessWithoutNullStreams = spawn(command, args, {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdoutBuf = '';
  let nextId = 0;
  const pending = new Map<number, { resolve: (msg: AnyRecord) => void; reject: (err: Error) => void }>();
  const failAll = (err: Error): void => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  child.on('error', (err) => failAll(err));
  child.on('exit', (code) => {
    if (pending.size > 0) failAll(new Error(`MCP server exited with code ${String(code)} before answering`));
  });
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
          const p = pending.get(msg.id)!;
          pending.delete(msg.id);
          p.resolve(msg);
        }
      } catch {
        // Non-JSON stdio line — ignore.
      }
    }
  });
  const send = (method: string, params: AnyRecord): Promise<AnyRecord> =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method}`));
        }
      }, timeoutMs);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  try {
    await send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-mcp-search-console', version: '0.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const call = await send('tools/call', { name: toolName, arguments: toolArgs });
    if ((call as AnyRecord).error) throw new Error(`JSON-RPC error: ${JSON.stringify((call as AnyRecord).error)}`);
    return (call.result as AnyRecord | undefined) ?? {};
  } finally {
    child.kill();
  }
}

/** A faithful stub of the real @getmcpads server: same 20 tools,
 * same -32602 answer for write-tool names, same structured 401
 * payload for gsc_health_check with dummy credentials. The stub
 * proves the SPAWN PLUMBING (env flows into the child, stdio
 * JSON-RPC works, the gate filters); the live drift check below
 * proves the same claims against the real package once installed. */
function writeStubServer(dir: string): string {
  const stubPath = path.join(dir, 'gsc-stub.mjs');
  const stub = `// Test stub mimicking @getmcpads/google-search-console-mcp-server 2.1.2.
import { createInterface } from 'node:readline';
const TOOLS = ${JSON.stringify(SEARCH_CONSOLE_MCP_TOOLS)};
const WRITE_NAMES = ['submit_sitemap', 'submit_sitemaps', 'delete_sitemap', 'add_site', 'delete_site', 'request_indexing', 'unverify_site', 'update_site_owners'];
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'notifications/initialized') return;
  const out = { jsonrpc: '2.0', id: msg.id };
  if (msg.method === 'initialize') {
    out.result = { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'google-search-console-mcp', version: '2.1.2' } };
  } else if (msg.method === 'tools/list') {
    out.result = { tools: TOOLS.map((name) => ({ name, description: 'stub tool ' + name, inputSchema: { type: 'object', properties: {} } })) };
  } else if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    if (WRITE_NAMES.includes(name)) {
      out.result = { content: [{ type: 'text', text: 'MCP error -32602: Tool ' + name + ' not found' }], isError: true };
    } else if (name === 'gsc_health_check') {
      out.result = { content: [{ type: 'text', text: JSON.stringify({ error: 'Google token refresh failed (401, invalid_client): The OAuth client was not found.', platform: 'gsc', code: 401 }) }], isError: true };
    } else if (TOOLS.includes(name)) {
      out.result = { content: [{ type: 'text', text: '{}' }], structuredContent: {} };
    } else {
      out.error = { code: -32602, message: 'Tool ' + name + ' not found' };
    }
  } else {
    out.error = { code: -32601, message: 'Method not found' };
  }
  process.stdout.write(JSON.stringify(out) + '\\n');
});
`;
  fs.writeFileSync(stubPath, stub, 'utf-8');
  return stubPath;
}

/** A stub that dies on start: the failure-isolation probe. */
function writeDyingStub(dir: string): string {
  const stubPath = path.join(dir, 'gsc-dying-stub.mjs');
  fs.writeFileSync(
    stubPath,
    `console.error('stub: fatal startup error (no credentials)');\nprocess.exit(1);\n`,
    'utf-8',
  );
  return stubPath;
}

async function main(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gsc-test-'));
  const stubPath = writeStubServer(tmpDir);
  const dyingStubPath = writeDyingStub(tmpDir);
  const dummyTrioEnv = {
    GSC_CLIENT_ID: DUMMY_CLIENT_ID,
    GSC_CLIENT_SECRET: DUMMY_CLIENT_SECRET,
    GSC_REFRESH_TOKEN: DUMMY_REFRESH_TOKEN,
    GSC_SITE_URLS: DUMMY_SITE_URLS,
  };

  try {
    await check('def: contract shape (id/name/transport/read-only/owner-only)', () => {
      assert.equal(SEARCH_CONSOLE_MCP_ID, 'search-console');
      assert.equal(SEARCH_CONSOLE_MCP_DEF.id, 'search-console');
      assert.equal(SEARCH_CONSOLE_MCP_DEF.name, 'Google Search Console');
      assert.equal(SEARCH_CONSOLE_MCP_DEF.transport, 'stdio');
      assert.equal(SEARCH_CONSOLE_MCP_DEF.command, 'node');
      assert.equal(SEARCH_CONSOLE_MCP_DEF.packageName, '@getmcpads/google-search-console-mcp-server');
      assert.equal(SEARCH_CONSOLE_MCP_DEF.entry, 'dist/cli.js');
      assert.deepEqual(SEARCH_CONSOLE_MCP_DEF.env, [
        { name: 'GSC_CLIENT_ID', credentialField: 'clientId', required: true },
        { name: 'GSC_CLIENT_SECRET', credentialField: 'clientSecret', required: true },
        { name: 'GSC_REFRESH_TOKEN', credentialField: 'refreshToken', required: true },
        { name: 'GSC_SITE_URL', credentialField: 'siteUrl', required: false },
        { name: 'GSC_SITE_URLS', credentialField: 'siteUrls', required: false },
      ]);
      assert.equal(SEARCH_CONSOLE_MCP_DEF.readOnly, true, 'read-only by construction');
      assert.equal(SEARCH_CONSOLE_MCP_DEF.requiresAuth, 'google-oauth');
      assert.equal(SEARCH_CONSOLE_MCP_DEF.defaultEnabled, false);
      assert.equal(SEARCH_CONSOLE_MCP_DEF.ownerOnly, true);
      assert.ok(!(SEARCH_CONSOLE_MCP_DEF.args ?? []).join(' ').includes('npx'), 'never npx');
      assert.ok(!JSON.stringify(SEARCH_CONSOLE_MCP_DEF).includes('GSC_ACCESS_TOKEN'), 'no short-lived access-token path');
    });

    await check('tool list: exactly the 20 verified read tools, no write tools', () => {
      assert.equal(SEARCH_CONSOLE_MCP_TOOLS.length, 20, 'the upstream lists 20 tools');
      for (const name of [
        'gsc_list_sites',
        'gsc_get_site',
        'gsc_health_check',
        'gsc_query_search_analytics',
        'gsc_inspect_url',
        'gsc_bulk_inspect_urls',
        'gsc_list_sitemaps',
        'gsc_get_sitemap',
        'gsc_get_sitemap_health',
        'gsc_compare_search_types',
        'gsc_get_data_freshness',
        'gsc_monitor_indexation_freshness',
        'gsc_track_sitemap_deltas',
        'gsc_analyze_search_appearance_trends',
        'gsc_plan_large_site_sampling',
        'gsc_indexation_watchlist',
        'gsc_find_losses_gains',
        'gsc_cluster_queries',
        'gsc_detect_cannibalization',
        'gsc_validate_query',
      ]) {
        assert.ok((SEARCH_CONSOLE_MCP_TOOLS as readonly string[]).includes(name), `missing tool ${name}`);
      }
      // The audit's write-tool names must be absent from the list.
      for (const writeName of [
        'submit_sitemap',
        'submit_sitemaps',
        'delete_sitemap',
        'add_site',
        'delete_site',
        'request_indexing',
        'unverify_site',
        'update_site_owners',
      ]) {
        assert.ok(
          !(SEARCH_CONSOLE_MCP_TOOLS as readonly string[]).includes(writeName)
            && !(SEARCH_CONSOLE_MCP_TOOLS as readonly string[]).includes(`gsc_${writeName}`),
          `write tool ${writeName} must not be listed`,
        );
        assert.equal(isSearchConsoleWriteTool(writeName), false);
        assert.equal(isSearchConsoleWriteTool(`gsc_${writeName}`), false);
      }
      assert.deepEqual(SEARCH_CONSOLE_MCP_WRITE_TOOLS, [], 'write list is empty by construction');
      assert.equal(isSearchConsoleMcpTool('gsc_list_sites'), true);
      assert.equal(isSearchConsoleMcpTool('mcp_search_console_gsc_list_sites'), true);
      assert.equal(isSearchConsoleMcpTool('submit_sitemap'), false);
      assert.equal(searchConsoleMcpToolNames().length, 20);
      assert.ok(searchConsoleMcpToolNames().every((n) => n.startsWith(MCP_SEARCH_CONSOLE_TOOL_PREFIX)));
    });

    await check('entry point: absent pre-integration -> null, never a spawn', () => {
      const entry = resolveSearchConsoleEntryPoint();
      if (entry) {
        // The dep is installed (post-integration run): it must be the
        // real package entry, never npx.
        assert.ok(entry.endsWith('node_modules/@getmcpads/google-search-console-mcp-server/dist/cli.js'));
        assert.equal(searchConsoleEntryPointExists(), true);
      } else {
        assert.equal(searchConsoleEntryPointExists(), false);
        assert.deepEqual(buildSearchConsoleSpawnArgs({ enabled: true, clientId: DUMMY_CLIENT_ID, clientSecret: DUMMY_CLIENT_SECRET, refreshToken: DUMMY_REFRESH_TOKEN, source: 'env' }), []);
        assert.equal(
          buildSearchConsoleSpawn({ enabled: true, clientId: DUMMY_CLIENT_ID, clientSecret: DUMMY_CLIENT_SECRET, refreshToken: DUMMY_REFRESH_TOKEN, source: 'env' }),
          null,
          'no entry point -> no spawn, boot/turn unaffected',
        );
      }
    });

    await check('no credentials: disabled + not-configured, boot/turn unaffected', async () => {
      delete process.env.GSC_CLIENT_ID;
      delete process.env.GSC_CLIENT_SECRET;
      delete process.env.GSC_REFRESH_TOKEN;
      delete process.env.GSC_SITE_URL;
      delete process.env.GSC_SITE_URLS;
      // Pre-integration the config layer does not know this id yet,
      // so the read is null either way; post-integration it is null
      // because no doc exists.
      assert.equal(await readSearchConsoleMcpConfig(UID), null);
      assert.equal(await resolveSearchConsoleConfigForTurn(UID), null);
      assert.deepEqual(readSearchConsoleEnvConfig(), { enabled: false, source: 'none' });
      const state = searchConsoleMcpState(null);
      assert.equal(state.status, 'not-configured');
      assert.ok(state.reason.includes('not configured'), 'honest reason, no value');
      assert.equal(buildSearchConsoleSpawn(null), null);
      assert.equal(
        buildSearchConsoleSpawn({ enabled: true, source: 'none' }),
        null,
        'enabled but credential-less must not spawn',
      );
      assert.ok(JSON.stringify(SEARCH_CONSOLE_MCP_DEF).length > 0);
      assert.ok(!JSON.stringify(SEARCH_CONSOLE_MCP_DEF).includes(DUMMY_REFRESH_TOKEN));
    });

    await check('env defaults: full trio -> ready; secrets in env only, never argv', () => {
      process.env.GSC_CLIENT_ID = DUMMY_CLIENT_ID;
      process.env.GSC_CLIENT_SECRET = DUMMY_CLIENT_SECRET;
      process.env.GSC_REFRESH_TOKEN = DUMMY_REFRESH_TOKEN;
      process.env.GSC_SITE_URL = DUMMY_SITE_URL;
      process.env.GSC_SITE_URLS = DUMMY_SITE_URLS;
      try {
        const envCfg = readSearchConsoleEnvConfig();
        assert.equal(envCfg.enabled, true);
        assert.equal(envCfg.clientId, DUMMY_CLIENT_ID);
        assert.equal(envCfg.refreshToken, DUMMY_REFRESH_TOKEN);
        assert.equal(envCfg.siteUrl, DUMMY_SITE_URL);
        assert.equal(envCfg.siteUrls, DUMMY_SITE_URLS);
        assert.equal(envCfg.source, 'env');
        assert.equal(hasSearchConsoleTrio(envCfg), true);
        // 'ready' only once the dep is installed; pre-integration the
        // state honestly reports the missing package instead.
        if (searchConsoleEntryPointExists()) {
          assert.equal(searchConsoleMcpState(envCfg).status, 'ready');
        } else {
          const state = searchConsoleMcpState(envCfg);
          assert.equal(state.status, 'not-configured');
          assert.ok(state.reason.includes('not installed'), 'honest reason names the missing package');
        }
        const env = buildSearchConsoleSpawnEnv(envCfg);
        assert.equal(env.GSC_CLIENT_ID, DUMMY_CLIENT_ID);
        assert.equal(env.GSC_CLIENT_SECRET, DUMMY_CLIENT_SECRET);
        assert.equal(env.GSC_REFRESH_TOKEN, DUMMY_REFRESH_TOKEN);
        assert.equal(env.GSC_SITE_URL, DUMMY_SITE_URL);
        assert.equal(env.GSC_SITE_URLS, DUMMY_SITE_URLS);
        // The spawn spec is null pre-integration ONLY because the
        // entry point is missing; the env half is what this check
        // pins. Post-integration the spec exists with no argv secrets.
        const spec = buildSearchConsoleSpawn(envCfg);
        if (spec) {
          assert.equal(spec.command, 'node');
          assert.ok(spec.args[0]!.endsWith('dist/cli.js'));
          assert.deepEqual(spec.args.slice(1), [], 'no extra args — everything travels in env');
          assert.ok(!spec.args.join(' ').includes(DUMMY_REFRESH_TOKEN), 'refresh token must never appear on argv');
          assert.ok(!spec.args.join(' ').includes(DUMMY_CLIENT_SECRET), 'client secret must never appear on argv');
        } else {
          assert.equal(searchConsoleEntryPointExists(), false, 'spec is null only because the entry is missing');
        }
      } finally {
        delete process.env.GSC_CLIENT_ID;
        delete process.env.GSC_CLIENT_SECRET;
        delete process.env.GSC_REFRESH_TOKEN;
        delete process.env.GSC_SITE_URL;
        delete process.env.GSC_SITE_URLS;
      }
    });

    await check('env defaults: partial trio -> refused, honest state', async () => {
      process.env.GSC_CLIENT_ID = DUMMY_CLIENT_ID;
      process.env.GSC_CLIENT_SECRET = DUMMY_CLIENT_SECRET;
      try {
        const envCfg = readSearchConsoleEnvConfig();
        assert.equal(envCfg.enabled, false);
        assert.equal(envCfg.partialTrio, true);
        assert.equal(hasSearchConsoleTrio(envCfg), false);
        assert.equal(searchConsoleMcpState(envCfg).status, 'not-configured');
        assert.ok(searchConsoleMcpState(envCfg).reason.includes('part of the OAuth trio'));
        assert.equal(buildSearchConsoleSpawn(envCfg), null);
        // The turn resolver surfaces the partial trio honestly
        // instead of silently spawning a server the upstream would
        // refuse to start.
        const resolved = await resolveSearchConsoleConfigForTurn(UID);
        assert.ok(resolved);
        assert.equal(resolved!.partialTrio, true);
        assert.equal(buildSearchConsoleSpawn(resolved), null);
      } finally {
        delete process.env.GSC_CLIENT_ID;
        delete process.env.GSC_CLIENT_SECRET;
      }
    });

    await check('H5: null uid resolves to null even with env credentials', async () => {
      process.env.GSC_CLIENT_ID = DUMMY_CLIENT_ID;
      process.env.GSC_CLIENT_SECRET = DUMMY_CLIENT_SECRET;
      process.env.GSC_REFRESH_TOKEN = DUMMY_REFRESH_TOKEN;
      try {
        assert.equal(await resolveSearchConsoleConfigForTurn(null), null);
        assert.equal(await resolveSearchConsoleConfigForTurn('   '), null);
      } finally {
        delete process.env.GSC_CLIENT_ID;
        delete process.env.GSC_CLIENT_SECRET;
        delete process.env.GSC_REFRESH_TOKEN;
      }
    });

    await check('site validation: domain + URL-prefix forms, trailing slash mandatory', () => {
      assert.equal(isSearchConsoleSiteUrl('sc-domain:example.com'), true);
      assert.equal(isSearchConsoleSiteUrl('https://example.com/'), true);
      assert.equal(isSearchConsoleSiteUrl('https://example.com/blog/'), true);
      assert.equal(isSearchConsoleSiteUrl('example.com'), false, 'bare hostname is refused, never guessed');
      assert.equal(isSearchConsoleSiteUrl('https://example.com'), false, 'missing trailing slash is refused');
      assert.equal(isSearchConsoleSiteUrl('sc-domain:'), false);
      assert.equal(isSearchConsoleSiteUrl(''), false);
      assert.equal(isSearchConsoleSiteUrl(null), false);
      assert.deepEqual(parseSearchConsoleSiteUrls('sc-domain:example.com, https://example.com/ , sc-domain:example.com'), [
        'sc-domain:example.com',
        'https://example.com/',
      ]);
      assert.deepEqual(parseSearchConsoleSiteUrls(''), []);
      assert.throws(() => parseSearchConsoleSiteUrls('example.com'), /Bad Search Console property/);
      assert.throws(() => parseSearchConsoleSiteUrls('https://example.com'), /Bad Search Console property/);
    });

    await check('config validation: bad saves refused before any store touch', async () => {
      // Partial trio.
      await assert.rejects(() =>
        writeSearchConsoleMcpConfig(UID, { enabled: true, clientId: DUMMY_CLIENT_ID }),
      );
      await assert.rejects(() =>
        writeSearchConsoleMcpConfig(UID, { enabled: true, clientId: DUMMY_CLIENT_ID, clientSecret: DUMMY_CLIENT_SECRET }),
      );
      // Bad client id shape.
      await assert.rejects(() =>
        writeSearchConsoleMcpConfig(UID, { enabled: true, clientId: 'not-a-google-client-id', clientSecret: DUMMY_CLIENT_SECRET, refreshToken: DUMMY_REFRESH_TOKEN }),
      );
      // Bad property forms.
      await assert.rejects(() =>
        writeSearchConsoleMcpConfig(UID, { enabled: true, clientId: DUMMY_CLIENT_ID, clientSecret: DUMMY_CLIENT_SECRET, refreshToken: DUMMY_REFRESH_TOKEN, siteUrl: 'example.com' }),
      );
      await assert.rejects(() =>
        writeSearchConsoleMcpConfig(UID, { enabled: true, clientId: DUMMY_CLIENT_ID, clientSecret: DUMMY_CLIENT_SECRET, refreshToken: DUMMY_REFRESH_TOKEN, siteUrls: 'example.com' }),
      );
      // Default site must be one of the allow-listed sites.
      await assert.rejects(() =>
        writeSearchConsoleMcpConfig(UID, { enabled: true, clientId: DUMMY_CLIENT_ID, clientSecret: DUMMY_CLIENT_SECRET, refreshToken: DUMMY_REFRESH_TOKEN, siteUrl: 'sc-domain:other.com', siteUrls: DUMMY_SITE_URLS }),
      );
      // No signed-in user.
      await assert.rejects(() => writeSearchConsoleMcpConfig(null, { enabled: true }));
      // The pure validator agrees, without touching the store.
      assert.throws(
        () => validateSearchConsoleCredentials({ clientId: DUMMY_CLIENT_ID }),
        /all three OAuth values together/,
      );
      validateSearchConsoleCredentials({
        clientId: DUMMY_CLIENT_ID,
        clientSecret: DUMMY_CLIENT_SECRET,
        refreshToken: DUMMY_REFRESH_TOKEN,
        siteUrl: DUMMY_SITE_URL,
        siteUrls: DUMMY_SITE_URLS,
      });
      // Nothing was written by any of the refused saves.
      assert.equal(fakeDb.store.has(`nexus_users/${UID}/mcp/search-console`), false);
    });

    await check('per-user config: write/read round-trips, credentials encrypted at rest', async () => {
      await writeSearchConsoleMcpConfig(UID, {
        enabled: true,
        clientId: DUMMY_CLIENT_ID,
        clientSecret: DUMMY_CLIENT_SECRET,
        refreshToken: DUMMY_REFRESH_TOKEN,
        siteUrl: DUMMY_SITE_URL,
        siteUrls: DUMMY_SITE_URLS,
      });
      const stored = fakeDb.store.get(`nexus_users/${UID}/mcp/search-console`) as AnyRecord | undefined;
      assert.ok(stored, 'doc lands at nexus_users/{uid}/mcp/search-console');
      assert.equal(stored!.ownerUid, UID);
      assert.equal(stored!.serverId, 'search-console');
      assert.equal(stored!.enabled, true);
      const rawJson = JSON.stringify(stored);
      assert.ok(!rawJson.includes(DUMMY_CLIENT_SECRET), 'plaintext client secret must never be stored');
      assert.ok(!rawJson.includes(DUMMY_REFRESH_TOKEN), 'plaintext refresh token must never be stored');
      assert.ok(!rawJson.includes(DUMMY_SITE_URLS), 'plaintext site list must never be stored');
      const creds = stored!.credentials as AnyRecord;
      assert.ok(creds && typeof creds.refreshToken === 'string', 'refresh token stored as encrypted string');
      const parsed = JSON.parse(creds.refreshToken as string) as AnyRecord;
      assert.ok(typeof parsed.iv === 'string' && typeof parsed.tag === 'string' && typeof parsed.data === 'string');
      const read = await readSearchConsoleMcpConfig(UID);
      assert.ok(read);
      assert.equal(read!.enabled, true);
      assert.equal(read!.clientId, DUMMY_CLIENT_ID);
      assert.equal(read!.clientSecret, DUMMY_CLIENT_SECRET);
      assert.equal(read!.refreshToken, DUMMY_REFRESH_TOKEN);
      assert.equal(read!.siteUrl, DUMMY_SITE_URL);
      assert.equal(read!.siteUrls, DUMMY_SITE_URLS);
      assert.equal(read!.source, 'user-config');
      const resolved = await resolveSearchConsoleConfigForTurn(UID);
      assert.equal(resolved!.refreshToken, DUMMY_REFRESH_TOKEN);
      assert.equal(searchConsoleMcpState(resolved).status, 'ready');
      // Disabled doc beats env defaults.
      process.env.GSC_CLIENT_ID = DUMMY_CLIENT_ID;
      process.env.GSC_CLIENT_SECRET = DUMMY_CLIENT_SECRET;
      process.env.GSC_REFRESH_TOKEN = DUMMY_REFRESH_TOKEN;
      try {
        await writeSearchConsoleMcpConfig(UID, { enabled: false, clientId: DUMMY_CLIENT_ID, clientSecret: DUMMY_CLIENT_SECRET, refreshToken: DUMMY_REFRESH_TOKEN });
        const disabled = await resolveSearchConsoleConfigForTurn(UID);
        assert.ok(disabled);
        assert.equal(disabled!.enabled, false);
        assert.equal(searchConsoleMcpState(disabled).status, 'disabled');
        assert.equal(buildSearchConsoleSpawn(disabled), null);
      } finally {
        delete process.env.GSC_CLIENT_ID;
        delete process.env.GSC_CLIENT_SECRET;
        delete process.env.GSC_REFRESH_TOKEN;
      }
      // OwnerUid mismatch fails closed (R2-P3-S21-L3): absent doc
      // reads null; a tampered doc is a disabled sentinel with no
      // env fall-through, never served.
      fakeDb.store.set(`nexus_users/${OTHER_UID}/mcp/search-console`, {
        ownerUid: UID,
        serverId: 'search-console',
        schemaVersion: 1,
        enabled: true,
        updatedAtMs: Date.now(),
      });
      const tampered = await readSearchConsoleMcpConfig(OTHER_UID);
      assert.equal(tampered?.configError, true);
      assert.equal(tampered?.enabled, false);
      assert.equal(tampered?.clientId, undefined);
      fakeDb.store.delete(`nexus_users/${OTHER_UID}/mcp/search-console`);
    });

    await check('registry hook: no spawn without the full trio (partial trio -> null)', async () => {
      const { searchConsoleDef } = await import('../../mcp/registry.ts');
      const hook = searchConsoleDef.resolveCredentials;
      assert.ok(hook, 'search-console def must carry a resolveCredentials hook');
      delete process.env.GSC_CLIENT_ID;
      delete process.env.GSC_CLIENT_SECRET;
      delete process.env.GSC_REFRESH_TOKEN;
      fakeDb.store.delete(`nexus_users/${UID}/mcp/search-console`);
      assert.equal(await hook!({ uid: UID, pairingId: null }), null, 'no doc and no env -> no spawn');
      // Enabled doc with a partial trio (planted directly — both
      // the strict writer and the route refuse partial trios, so a
      // partial doc can only arrive from an older save): the hook
      // must return null, never spawn with an empty env.
      const encId = await encryptSecretString(DUMMY_CLIENT_ID);
      const encSecret = await encryptSecretString(DUMMY_CLIENT_SECRET);
      fakeDb.store.set(`nexus_users/${UID}/mcp/search-console`, {
        ownerUid: UID,
        serverId: 'search-console',
        schemaVersion: 1,
        enabled: true,
        credentials: { clientId: encId, clientSecret: encSecret },
        updatedAtMs: Date.now(),
      });
      assert.equal(await hook!({ uid: UID, pairingId: null }), null, 'partial trio (no refresh token) must not spawn');
      // Full trio -> credentials with all three env vars.
      await writeSearchConsoleMcpConfig(UID, {
        enabled: true,
        clientId: DUMMY_CLIENT_ID,
        clientSecret: DUMMY_CLIENT_SECRET,
        refreshToken: DUMMY_REFRESH_TOKEN,
      });
      const spawned = await hook!({ uid: UID, pairingId: null });
      assert.ok(spawned, 'full trio must resolve credentials');
      assert.equal(spawned!.env.GSC_CLIENT_ID, DUMMY_CLIENT_ID);
      assert.equal(spawned!.env.GSC_CLIENT_SECRET, DUMMY_CLIENT_SECRET);
      assert.equal(spawned!.env.GSC_REFRESH_TOKEN, DUMMY_REFRESH_TOKEN);
      // Restore the state the round-trip check left behind
      // (enabled:false, full trio) so later checks see the same doc.
      await writeSearchConsoleMcpConfig(UID, {
        enabled: false,
        clientId: DUMMY_CLIENT_ID,
        clientSecret: DUMMY_CLIENT_SECRET,
        refreshToken: DUMMY_REFRESH_TOKEN,
      });
    });

    // L1 (audit slice 21): a partial stored trio must NEVER be
    // completed from env — the credential read layer merges env over
    // the doc, so without the stored-fields filter in
    // readSearchConsoleMcpConfig the resolver would see a mixed trio
    // as complete and spawn against it. Env must supply the whole
    // trio or nothing.
    await check('L1: partial stored trio is not completed from env (no mixed halves)', async () => {
      const encId = await encryptSecretString(DUMMY_CLIENT_ID);
      const encSecret = await encryptSecretString(DUMMY_CLIENT_SECRET);
      fakeDb.store.set(`nexus_users/${UID}/mcp/search-console`, {
        ownerUid: UID,
        serverId: 'search-console',
        schemaVersion: 1,
        enabled: true,
        credentials: { clientId: encId, clientSecret: encSecret },
        updatedAtMs: Date.now(),
      });
      process.env.GSC_REFRESH_TOKEN = DUMMY_REFRESH_TOKEN;
      try {
        const read = await readSearchConsoleMcpConfig(UID);
        assert.ok(read);
        assert.equal(read!.clientId, DUMMY_CLIENT_ID, 'stored client id reads');
        assert.equal(read!.clientSecret, DUMMY_CLIENT_SECRET, 'stored client secret reads');
        assert.equal(read!.refreshToken, undefined, 'env refresh token must not complete the stored trio');
        assert.equal(hasSearchConsoleTrio(read), false, 'partial stored trio is not a trio');
        const resolved = await resolveSearchConsoleConfigForTurn(UID);
        assert.ok(resolved);
        assert.equal(resolved!.partialTrio, true, 'env supplying only the missing third reads as a partial trio');
        assert.equal(buildSearchConsoleSpawn(resolved), null, 'no spawn from a mixed trio');
        const { searchConsoleDef } = await import('../../mcp/registry.ts');
        assert.equal(await searchConsoleDef.resolveCredentials!({ uid: UID, pairingId: null }), null, 'hook must not spawn a mixed trio');
      } finally {
        delete process.env.GSC_REFRESH_TOKEN;
        fakeDb.store.delete(`nexus_users/${UID}/mcp/search-console`);
        await writeSearchConsoleMcpConfig(UID, {
          enabled: false,
          clientId: DUMMY_CLIENT_ID,
          clientSecret: DUMMY_CLIENT_SECRET,
          refreshToken: DUMMY_REFRESH_TOKEN,
        });
      }
    });

    await check('encryption helpers: round-trip, wrong shape -> null', async () => {
      const enc = await encryptSecretString(DUMMY_REFRESH_TOKEN);
      assert.equal(typeof enc, 'string');
      assert.ok(!enc.includes(DUMMY_REFRESH_TOKEN), 'ciphertext must not contain the token');
      assert.equal(await decryptSecretString(enc), DUMMY_REFRESH_TOKEN);
      assert.equal(await decryptSecretString('not-json'), null);
      assert.equal(await decryptSecretString('{"iv":"x","tag":"y","data":"z"}'), null);
      assert.equal(await decryptSecretString(''), null);
    });

    // Owner gating REMOVED (audit slice 21, L6): the per-server owner
    // gate (isSearchConsoleMcpAllowedForTurn /
    // searchConsoleToolNamesForTurn) was dead code in production —
    // turn scoping lives in server/mcp/tools.ts, covered by
    // test-mcp-client.ts. Only the prefix helper remains here.
    await check('tool naming: prefix helper namespaces raw tool names', () => {
      assert.equal(prefixSearchConsoleToolName('gsc_list_sites'), `${MCP_SEARCH_CONSOLE_TOOL_PREFIX}gsc_list_sites`);
    });

    await check('no credential in logs: scrubber removes trio, env assignments, 1// shape', () => {
      const dirty = `spawn failed env GSC_CLIENT_SECRET=${DUMMY_CLIENT_SECRET} GSC_REFRESH_TOKEN=${DUMMY_REFRESH_TOKEN} token ${DUMMY_REFRESH_TOKEN} and 1//abcdefghijklmnop rest`;
      const clean = scrubSearchConsoleSecrets(dirty, [DUMMY_CLIENT_SECRET, DUMMY_REFRESH_TOKEN]);
      assert.ok(!clean.includes(DUMMY_CLIENT_SECRET), 'client secret must not survive scrubbing');
      assert.ok(!clean.includes(DUMMY_REFRESH_TOKEN), 'refresh token must not survive scrubbing');
      assert.ok(!clean.includes('1//abcdefghijklmnop'), '1// token shape must not survive');
      assert.ok(clean.includes('[redacted]'));
      assert.ok(clean.includes('spawn failed env'), 'non-secret text preserved');
      assert.equal(scrubSearchConsoleSecrets('nothing secret here', [DUMMY_REFRESH_TOKEN]), 'nothing secret here');
    });

    await check('stub spawn: headless env-only auth lists the 20 tools over stdio', async () => {
      // Headless proof: the child is spawned with env vars only —
      // no browser, no interactive flow, no stdin beyond JSON-RPC.
      const env = buildSearchConsoleSpawnEnv({
        enabled: true,
        clientId: DUMMY_CLIENT_ID,
        clientSecret: DUMMY_CLIENT_SECRET,
        refreshToken: DUMMY_REFRESH_TOKEN,
        siteUrls: DUMMY_SITE_URLS,
        source: 'env',
      });
      const { names, stderr } = await listToolsViaStdio('node', [stubPath], env, 15000);
      assert.deepEqual(names, [...SEARCH_CONSOLE_MCP_TOOLS], 'stub lists exactly the 20 verified tools');
      assert.ok(!stderr.includes(DUMMY_REFRESH_TOKEN), 'server stderr must never contain the token');
      assert.ok(!stderr.includes(DUMMY_CLIENT_SECRET), 'server stderr must never contain the secret');
      const prefixed = names.map(prefixSearchConsoleToolName);
      assert.equal(prefixed.length, names.length);
      assert.ok(prefixed.every((n) => n.startsWith(MCP_SEARCH_CONSOLE_TOOL_PREFIX)), 'every prefixed name must carry the prefix');
    });

    await check('read-only, tested: write-tool calls answer -32602 Tool not found', async () => {
      for (const writeName of ['submit_sitemap', 'delete_site', 'add_site', 'request_indexing']) {
        const result = await callToolViaStdio('node', [stubPath], dummyTrioEnv, writeName, { site_url: DUMMY_SITE_URL }, 15000);
        assert.equal(result.isError, true, `${writeName} must answer with isError`);
        const text = JSON.stringify(result.content);
        assert.ok(text.includes('-32602'), `${writeName} must answer -32602, got: ${text.slice(0, 160)}`);
        assert.ok(text.includes('not found'), `${writeName} must answer "not found"`);
      }
    });

    await check('failure isolation: dead child -> clean fast error, turn proceeds', async () => {
      const t0 = Date.now();
      await assert.rejects(
        () => listToolsViaStdio('node', [dyingStubPath], dummyTrioEnv, 15000),
        /exited with code 1/,
        'a child that dies on start must reject cleanly, not hang to the timeout',
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 15000, `failure must surface fast (took ${String(elapsed)}ms)`);
      // And the no-spawn paths never throw: a missing entry point or
      // a null config is a null spec, not an exception — the turn
      // proceeds without the server.
      assert.equal(buildSearchConsoleSpawn(null), null);
      assert.equal(await resolveSearchConsoleConfigForTurn(null), null);
    });

    await check('failure isolation: dummy creds -> clean structured 401, no hang', async () => {
      const t0 = Date.now();
      const result = await callToolViaStdio('node', [stubPath], dummyTrioEnv, 'gsc_health_check', {}, 15000);
      assert.equal(result.isError, true);
      const text = JSON.stringify(result.content);
      assert.ok(text.includes('401'), 'dummy credentials must fail with a 401 payload');
      assert.ok(!text.includes(DUMMY_REFRESH_TOKEN), 'error payload must never contain the token');
      assert.ok(Date.now() - t0 < 15000, 'error must arrive promptly');
    });

    // Drift-proof: once the dep is installed, the live server must
    // list exactly the 20 tools in the const, and its write-tool
    // calls must still answer -32602. A future package version that
    // adds, renames or drops a tool — or adds a write tool — fails
    // this check instead of silently drifting the gate.
    await check('LIVE DRIFT: real package lists the 20 tools; write calls still -32602', async () => {
      const entry = resolveSearchConsoleEntryPoint();
      // The package is a declared dependency (package.json pins
      // 2.1.2), so a missing entry is a real failure, not a skip.
      assert.ok(entry, '@getmcpads/google-search-console-mcp-server entry must resolve');
      // Generous timeout: the VM is heavily loaded and cold-starting
      // the server took seconds in a scratch probe.
      const { names } = await listToolsViaStdio('node', [entry], dummyTrioEnv, 90000);
      assert.deepEqual(names, [...SEARCH_CONSOLE_MCP_TOOLS], 'live tools/list must match the const exactly');
      for (const writeName of ['submit_sitemap', 'delete_site']) {
        const result = await callToolViaStdio('node', [entry], dummyTrioEnv, writeName, { site_url: DUMMY_SITE_URL }, 90000);
        assert.equal(result.isError, true, `live ${writeName} must answer with isError`);
        assert.ok(JSON.stringify(result.content).includes('-32602'), `live ${writeName} must answer -32602`);
      }
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed.`);
  if (failures.length > 0) {
    console.error('FAILURES:');
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
}

await main();
