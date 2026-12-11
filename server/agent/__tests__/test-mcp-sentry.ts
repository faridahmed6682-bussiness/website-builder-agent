// Sentry MCP server (MCP five-servers slice) tests.
// Run: TMPDIR=~/tmp-mcp5-sentry npx tsx server/agent/__tests__/test-mcp-sentry.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers the contract the integration coordinator wires against:
//  - the def resolves to a real entry point (node, never npx) — or
//    honestly reports "not configured" when the package is not yet
//    installed (the coordinator's `npm i -S @sentry/mcp-server@4.6.0`);
//  - with NO credentials anywhere the server is DISABLED and boot/turn
//    are unaffected (the key test — Sentry is optional);
//  - config validation: a malformed token/host is refused before the
//    store is touched; a valid token is never on argv, only in env;
//  - owner-scoping: signed-out / non-owner -> zero mcp_sentry_* tools;
//  - no credential value appears in any log/error output;
//  - the stored access token is encrypted at rest (key-pool helpers);
//  - the live tool listing matches the pinned package: --skills inspect
//    lists exactly the 54 read-only tools and ZERO write tools, while
//    the default (no --skills) lists the 25 excluded tools — proving
//    the --skills inspect flag is the read-only enforcement;
//  - failure isolation: a dead/missing server yields a clean null or
//    a clean exit-code error, never a hang or a broken turn.
//
// WIRING NOTE: 'sentry' is not yet in the config layer's allow-lists
// (McpServerId, isMcpServerId) — the coordinator adds it. The doc
// round-trip checks below are wiring-aware: while unwired they assert
// the honest pre-wiring behaviour (doc reads as absent, writes are
// refused with 'Unknown MCP server'); once wired the SAME checks run
// the full encrypted round-trip. No test edit is needed at wiring time.
//
// No live services: a FakeFirestore stands in for the Admin SDK handle,
// and the spawned server is the installed local package only (dummy
// token — tools/list needs no network and no real Sentry account). When
// the package is not installed, the live-listing checks fall back to
// the verification tarball unpacked at /tmp/sentry-mcp-inspect (this
// sandbox only) and otherwise SKIP loudly instead of failing — the
// install is the coordinator's step, not this slice's.

import assert from 'node:assert';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Fake Firebase uid (test fixture only — not a real account id).
const UID = 'firebase-uid-test-00000000000000000002';

// Test-only encryption key (64 hex chars) — not a real secret.
process.env.KEY_POOL_ENCRYPTION_KEY = 'cc'.repeat(32);
// Start clean: no env credentials unless a check sets them.
delete process.env.SENTRY_AUTH_TOKEN;
delete process.env.SENTRY_HOST;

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

const { setMcpConfigDbForTests, isMcpServerId } = await import('../../mcp/configRoutes.ts');

// NOTE: configRoutes.ts is imported BEFORE servers/sentry.ts here —
// the same import-order belt-and-braces as test-mcp-supabase.ts
// (configRoutes lazily imports client inside its POST handler, so the
// cycle configRoutes -> client -> registry -> servers/sentry ->
// configRoutes is closed at the source).
const {
  SENTRY_MCP_DEF,
  SENTRY_MCP_PACKAGE_VERSION,
  MCP_SENTRY_TOOL_PREFIX,
  SENTRY_MCP_INSPECT_TOOLS,
  SENTRY_MCP_WRITE_TOOLS,
  SENTRY_MCP_WRITE_TOOLS_EXCLUDED_BY_SKILL,
  resolveSentryEntryPoint,
  sentryEntryPointExists,
  isSentryWriteTool,
  isSentryInspectTool,
  isValidSentryAuthToken,
  isValidSentryHost,
  readSentryMcpConfig,
  writeSentryMcpConfig,
  readSentryEnvConfig,
  resolveSentryConfigForTurn,
  sentryMcpState,
  buildSentrySpawn,
  buildSentrySpawnArgs,
  buildSentrySpawnEnv,
  prefixSentryToolName,
  scrubSentrySecrets,
} = await import('../../mcp/servers/sentry.ts');

setMcpConfigDbForTests(fakeDb as never);

/** True once the coordinator adds 'sentry' to the config layer's
 * allow-list (McpServerId / isMcpServerId). The doc round-trip checks
 * adapt to it — see the WIRING NOTE at the top. */
const SENTRY_WIRED: boolean = isMcpServerId('sentry');

// Dummy credentials — fixtures only, never a real token.
const DUMMY_TOKEN = `sntryu_${'a'.repeat(32)}`;
const DUMMY_LEGACY_TOKEN = 'ab'.repeat(32);
const DUMMY_HOST = 'sentry.example.com';

const failures: string[] = [];
let checks = 0;
// L2 (audit slice 29): checks that SKIP (live drift when the package
// is not installed) are recorded here and printed in the summary —
// a PASS with skips must not read as full coverage.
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
): Promise<{ names: string[]; serverVersion: string; stderr: string }> {
  const child: ChildProcessWithoutNullStreams = spawn(command, args, {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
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
      clientInfo: { name: 'test-mcp-sentry', version: '0.0.0' },
    });
    const serverInfo = (init.result as AnyRecord | undefined)?.serverInfo as AnyRecord | undefined;
    assert.ok(serverInfo, 'initialize must return serverInfo');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const tools = await send('tools/list', {});
    const list = (tools.result as AnyRecord | undefined)?.tools;
    assert.ok(Array.isArray(list), 'tools/list must return a tools array');
    return {
      names: (list as Array<{ name: string }>).map((t) => t.name),
      serverVersion: String(serverInfo?.version ?? ''),
      stderr,
    };
  } finally {
    child.kill();
  }
}

/** Entry point for the live-listing checks: the installed package
 * first; the verification tarball unpacked in /tmp second (sandbox
 * only); null when neither exists — the checks then SKIP loudly. */
function liveEntryPoint(): string | null {
  const installed = resolveSentryEntryPoint();
  if (installed) return installed;
  const unpacked = '/tmp/sentry-mcp-inspect/package/dist/sentry-mcp.cjs';
  try {
    if (fs.existsSync(unpacked) && fs.statSync(unpacked).isFile()) return unpacked;
  } catch {
    return null;
  }
  return null;
}

async function main(): Promise<void> {
  try {
    await check('def: contract shape (id/name/transport/read-only/owner-only)', () => {
      assert.equal(SENTRY_MCP_DEF.id, 'sentry');
      assert.equal(SENTRY_MCP_DEF.name, 'Sentry');
      assert.equal(SENTRY_MCP_DEF.transport, 'stdio');
      assert.equal(SENTRY_MCP_DEF.command, 'node');
      assert.equal(SENTRY_MCP_DEF.packageName, '@sentry/mcp-server');
      assert.equal(SENTRY_MCP_DEF.entry, 'dist/sentry-mcp.cjs');
      assert.deepEqual(SENTRY_MCP_DEF.env, [
        { name: 'SENTRY_AUTH_TOKEN', credentialField: 'accessToken', required: true },
        { name: 'SENTRY_HOST', credentialField: 'host', required: false },
      ]);
      assert.equal(SENTRY_MCP_DEF.readOnly, true);
      assert.equal(SENTRY_MCP_DEF.requiresAuth, 'sentry');
      assert.equal(SENTRY_MCP_DEF.defaultEnabled, false);
      assert.equal(SENTRY_MCP_DEF.ownerOnly, true);
      assert.ok(!(SENTRY_MCP_DEF.args ?? []).join(' ').includes('npx'), 'never npx');
      assert.equal(SENTRY_MCP_PACKAGE_VERSION, '4.6.0');
      // The def itself carries no secret.
      assert.ok(!JSON.stringify(SENTRY_MCP_DEF).includes('sntryu_'));
    });

    await check('def: entry point resolves to a real file when installed, null otherwise', () => {
      const entry = resolveSentryEntryPoint();
      if (entry) {
        assert.ok(entry.endsWith('node_modules/@sentry/mcp-server/dist/sentry-mcp.cjs'));
        assert.equal(sentryEntryPointExists(), true);
        assert.equal(SENTRY_MCP_DEF.command, 'node');
      } else {
        // Package not installed in this tree yet (coordinator step):
        // the honest answer is null, never a guessed path.
        assert.equal(sentryEntryPointExists(), false);
        assert.deepEqual(
          buildSentrySpawn({ enabled: true, accessToken: DUMMY_TOKEN, source: 'env' }),
          null,
          'no entry point -> no spawn spec, turn proceeds without Sentry',
        );
      }
    });

    await check('spawn args: --skills inspect only; token in env, never argv', () => {
      const cfg = { enabled: true, accessToken: DUMMY_TOKEN, host: DUMMY_HOST, source: 'env' as const };
      const spec = buildSentrySpawn(cfg);
      if (!sentryEntryPointExists()) {
        assert.equal(spec, null, 'no entry point -> no spawn spec');
      } else {
        assert.ok(spec, 'spawn spec must exist with env credentials');
        assert.equal(spec!.command, 'node');
        assert.deepEqual(spec!.args.slice(1), ['--skills', 'inspect']);
        assert.ok(!spec!.args.join(' ').includes('npx'), 'never npx');
        assert.ok(!spec!.args.join(' ').includes(DUMMY_TOKEN), 'token never on argv');
        assert.ok(!spec!.args.join(' ').includes('--access-token'), 'never --access-token');
      }
      // Args/env builders are pure functions of the config — they hold
      // even when the entry point is absent (args is [] then).
      const args = buildSentrySpawnArgs(cfg);
      if (sentryEntryPointExists()) {
        assert.deepEqual(args.slice(1), ['--skills', 'inspect']);
      } else {
        assert.deepEqual(args, []);
      }
      const env = buildSentrySpawnEnv(cfg);
      assert.equal(env.SENTRY_AUTH_TOKEN, DUMMY_TOKEN);
      assert.equal(env.SENTRY_HOST, DUMMY_HOST);
      assert.equal(buildSentrySpawnEnv({ enabled: true, source: 'env' }).SENTRY_AUTH_TOKEN, undefined);
      assert.deepEqual(buildSentrySpawnEnv({ enabled: true, accessToken: DUMMY_TOKEN, source: 'env' }), {
        SENTRY_AUTH_TOKEN: DUMMY_TOKEN,
      });
    });

    await check('no credentials: disabled + not-configured, boot/turn unaffected', async () => {
      delete process.env.SENTRY_AUTH_TOKEN;
      delete process.env.SENTRY_HOST;
      assert.equal(await readSentryMcpConfig(UID), null);
      assert.equal(await resolveSentryConfigForTurn(UID), null);
      assert.equal(await resolveSentryConfigForTurn(null), null);
      assert.deepEqual(readSentryEnvConfig(), { enabled: false, source: 'none' });
      const state = sentryMcpState(null);
      assert.equal(state.status, 'not-configured');
      assert.ok(state.reason.includes('not configured'), 'honest reason, no value');
      assert.equal(buildSentrySpawn(null), null);
      assert.equal(buildSentrySpawn({ enabled: true, source: 'none' }), null);
      assert.equal(buildSentrySpawn({ enabled: false, accessToken: DUMMY_TOKEN, source: 'env' }), null);
    });

    await check('env defaults: token -> ready; host passthrough; no token -> none', () => {
      process.env.SENTRY_AUTH_TOKEN = DUMMY_TOKEN;
      process.env.SENTRY_HOST = DUMMY_HOST;
      try {
        const envCfg = readSentryEnvConfig();
        assert.equal(envCfg.enabled, true);
        assert.equal(envCfg.accessToken, DUMMY_TOKEN);
        assert.equal(envCfg.host, DUMMY_HOST);
        assert.equal(envCfg.source, 'env');
        const state = sentryMcpState(envCfg);
        // With the package installed this is 'ready'; without it the
        // state honestly reports the missing package instead.
        assert.ok(state.status === 'ready' || state.status === 'not-configured');
        if (!sentryEntryPointExists()) {
          assert.ok(state.reason.includes('not installed'));
        }
      } finally {
        delete process.env.SENTRY_AUTH_TOKEN;
        delete process.env.SENTRY_HOST;
      }
      assert.deepEqual(readSentryEnvConfig(), { enabled: false, source: 'none' });
    });

    await check('token validation: malformed tokens refused before the store', async () => {
      // Valid shapes.
      assert.equal(isValidSentryAuthToken(DUMMY_TOKEN), true);
      assert.equal(isValidSentryAuthToken(DUMMY_LEGACY_TOKEN), true);
      assert.equal(isValidSentryAuthToken(`sntryu_${'B-9_x'.repeat(6)}`), true);
      // Invalid shapes — each must be refused by the writer before any
      // Firestore touch (so this holds even while unwired). Empty is
      // NOT in this list: an empty token means "no credential" (the
      // writer only validates a token that is actually supplied, like
      // the Supabase writer) — the validator alone rejects it.
      assert.equal(isValidSentryAuthToken(''), false);
      assert.equal(isValidSentryAuthToken('   '), false);
      // A token with surrounding whitespace trims to a valid token
      // (same as the Supabase writer) — it is not rejected.
      assert.equal(isValidSentryAuthToken(`  ${DUMMY_TOKEN}\n`), true);
      for (const bad of ['not-a-token', 'sbp_abcdef0123456789', 'sntryu_', 'sntryu_short', `sntryu_${'a'.repeat(10)}`, `sntryu_${'a'.repeat(20)} has space`, '-sntryu_abcdef0123456789abcdef']) {
        assert.equal(isValidSentryAuthToken(bad), false, `must reject: ${JSON.stringify(bad)}`);
        await assert.rejects(
          writeSentryMcpConfig(UID, { enabled: true, accessToken: bad }),
          /Sentry token must be/,
          `writer must refuse: ${JSON.stringify(bad)}`,
        );
      }
      // Host validation.
      assert.equal(isValidSentryHost(''), true, 'empty host = sentry.io');
      assert.equal(isValidSentryHost(DUMMY_HOST), true);
      assert.equal(isValidSentryHost('https://sentry.example.com'), false, 'no scheme');
      assert.equal(isValidSentryHost('sentry.example.com/path'), false, 'no path');
      assert.equal(isValidSentryHost('sentry.example.com:9000'), false, 'no port');
      assert.equal(isValidSentryHost('-sentry.example.com'), false, 'no leading dash');
      assert.equal(isValidSentryHost('localhost'), false, 'must be a dotted hostname');
      await assert.rejects(
        writeSentryMcpConfig(UID, { enabled: true, accessToken: DUMMY_TOKEN, host: 'https://sentry.example.com' }),
        /Sentry host must be/,
      );
      // A null uid is refused before the store too.
      await assert.rejects(
        writeSentryMcpConfig(null, { enabled: true, accessToken: DUMMY_TOKEN }),
        /signed-in Google account/,
      );
    });

    await check('per-user config doc: encrypted round-trip once wired; honest null while unwired', async () => {
      if (!SENTRY_WIRED) {
        // Pre-wiring behaviour: the allow-list refuses the id, so the
        // doc reads as absent and the writer refuses outright. Seed a
        // doc directly into the fake store to prove the read still
        // returns null (never a half-wired config).
        const { encryptSecretString } = await import('../userKeyPools.ts');
        fakeDb.store.set(`nexus_users/${UID}/mcp/sentry`, {
          ownerUid: UID,
          serverId: 'sentry',
          schemaVersion: 1,
          enabled: true,
          credentials: { accessToken: await encryptSecretString(DUMMY_TOKEN) },
          updatedAtMs: Date.now(),
        });
        assert.equal(await readSentryMcpConfig(UID), null, 'unwired: doc reads as absent');
        await assert.rejects(
          writeSentryMcpConfig(UID, { enabled: true, accessToken: DUMMY_TOKEN }),
          /Unknown MCP server/,
          'unwired: writer refuses the unknown server id',
        );
        fakeDb.store.delete(`nexus_users/${UID}/mcp/sentry`);
        console.log('  (note: Sentry not yet in the config allow-list — doc checks ran in pre-wiring mode)');
        return;
      }
      // Wired: full round-trip through the config layer.
      await writeSentryMcpConfig(UID, { enabled: true, accessToken: DUMMY_TOKEN, host: DUMMY_HOST });
      const stored = fakeDb.store.get(`nexus_users/${UID}/mcp/sentry`);
      assert.ok(stored, 'doc must be stored');
      assert.equal(stored!.ownerUid, UID);
      const storedCreds = stored!.credentials as Record<string, string>;
      assert.ok(storedCreds.accessToken && storedCreds.accessToken !== DUMMY_TOKEN, 'token encrypted at rest');
      assert.ok(storedCreds.host && storedCreds.host !== DUMMY_HOST, 'host encrypted at rest');
      const read = await readSentryMcpConfig(UID);
      assert.ok(read, 'doc must read back');
      assert.equal(read!.enabled, true);
      assert.equal(read!.accessToken, DUMMY_TOKEN);
      assert.equal(read!.host, DUMMY_HOST);
      assert.equal(read!.source, 'user-config');
      const resolved = await resolveSentryConfigForTurn(UID);
      assert.ok(resolved && resolved.accessToken === DUMMY_TOKEN);
      // Disabled doc beats env defaults.
      process.env.SENTRY_AUTH_TOKEN = DUMMY_TOKEN;
      try {
        await writeSentryMcpConfig(UID, { enabled: false, accessToken: DUMMY_TOKEN });
        const disabled = await resolveSentryConfigForTurn(UID);
        assert.ok(disabled && disabled.enabled === false);
        assert.equal(buildSentrySpawn(disabled), null, 'disabled -> no spawn');
      } finally {
        delete process.env.SENTRY_AUTH_TOKEN;
      }
      // Enabled doc without credentials falls through to env for the
      // token only — and the doc's host still governs.
      await writeSentryMcpConfig(UID, { enabled: true, host: DUMMY_HOST });
      process.env.SENTRY_AUTH_TOKEN = DUMMY_TOKEN;
      try {
        const viaEnv = await resolveSentryConfigForTurn(UID);
        assert.ok(viaEnv && viaEnv.accessToken === DUMMY_TOKEN);
        assert.equal(viaEnv!.host, DUMMY_HOST, 'doc host governs over env');
      } finally {
        delete process.env.SENTRY_AUTH_TOKEN;
      }
      fakeDb.store.delete(`nexus_users/${UID}/mcp/sentry`);
    });

    // Owner gating REMOVED (audit slice 21, L6): the per-server owner
    // gate (isSentryMcpAllowedForTurn / sentryToolNamesForTurn) was
    // dead code in production — turn scoping lives in
    // server/mcp/tools.ts, covered by test-mcp-client.ts (including
    // the M1 call-time refusal of the two mutating tools). Only the
    // prefix helper remains here.
    await check('tool naming: prefix helper namespaces raw tool names', () => {
      const names = SENTRY_MCP_INSPECT_TOOLS.map((t) => prefixSentryToolName(t));
      assert.equal(names.length, 54);
      assert.ok(names.every((n) => n.startsWith(MCP_SENTRY_TOOL_PREFIX)));
      assert.equal(prefixSentryToolName('find_issues'), 'mcp_sentry_find_issues');
    });

    await check('write tools: the two mutating tools in the inspect listing are gated; the excluded set stays unlisted', () => {
      // M1 (audit slice 21): the --skills inspect listing contains two
      // mutating tools — they stay in the 54-tool inspect set (the
      // live server really lists them) but they ARE write tools and
      // are refused at call time in tools.ts (no Sentry write opt-in
      // exists, so the refusal is unconditional).
      assert.deepEqual([...SENTRY_MCP_WRITE_TOOLS], ['onboarding_status_update', 'submit_feedback_to_sentry_team']);
      for (const tool of SENTRY_MCP_WRITE_TOOLS) {
        assert.equal(isSentryWriteTool(tool), true, `${tool} must be a write tool`);
        assert.equal(isSentryInspectTool(tool), true, `${tool} is still in the live inspect listing`);
      }
      for (const tool of SENTRY_MCP_INSPECT_TOOLS) {
        if ((SENTRY_MCP_WRITE_TOOLS as readonly string[]).includes(tool)) continue;
        assert.equal(isSentryWriteTool(tool), false, `${tool} must not be a write tool`);
        assert.equal(isSentryInspectTool(tool), true);
      }
      for (const tool of SENTRY_MCP_WRITE_TOOLS_EXCLUDED_BY_SKILL) {
        assert.equal(isSentryInspectTool(tool), false, `${tool} must not be in the inspect set`);
        assert.equal(isSentryWriteTool(tool), true, 'R2-P2-S21-M1: excluded tools are refused by spawn flag AND runtime gate');
      }
      assert.equal(SENTRY_MCP_WRITE_TOOLS_EXCLUDED_BY_SKILL.length, 25);
      assert.equal(SENTRY_MCP_INSPECT_TOOLS.length, 54);
      // No overlap between the inspect set and the excluded set
      // (the two write tools live in BOTH the inspect set and the
      // write set — that overlap is the M1 fix, not a leak).
      const inspect = new Set(SENTRY_MCP_INSPECT_TOOLS);
      for (const tool of SENTRY_MCP_WRITE_TOOLS_EXCLUDED_BY_SKILL) {
        assert.ok(!inspect.has(tool), `${tool} in both sets`);
      }
    });

    await check('secret scrubbing: no token value in any log/error output', () => {
      const dirty = `spawn failed env SENTRY_AUTH_TOKEN=${DUMMY_TOKEN} token ${DUMMY_TOKEN} and sntryu_abcdef0123456789abcdef rest`;
      const clean = scrubSentrySecrets(dirty, [DUMMY_TOKEN]);
      assert.ok(!clean.includes(DUMMY_TOKEN), 'token value must not survive scrubbing');
      assert.ok(!clean.includes('sntryu_abcdef0123456789abcdef'), 'token-shaped value must not survive');
      assert.ok(clean.includes('spawn failed env'), 'non-secret text preserved');
      assert.ok(clean.includes('SENTRY_AUTH_TOKEN=[redacted]'), 'env assignment redacted');
      assert.ok(scrubSentrySecrets('', [DUMMY_TOKEN]).length === 0);
      assert.equal(scrubSentrySecrets('nothing secret here', []), 'nothing secret here');
    });

    await check('failure isolation: dead stub exits cleanly, turn proceeds (no hang)', async () => {
      const tmpDir = process.env.TMPDIR || os.tmpdir();
      const stubPath = path.join(tmpDir, 'test-mcp-sentry-stub.cjs');
      fs.writeFileSync(stubPath, "console.error('stub: refusing to start'); process.exit(1);\n");
      try {
        const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const child = spawn('node', [stubPath], { stdio: ['ignore', 'pipe', 'pipe'] });
          let stderr = '';
          child.stderr.on('data', (d: Buffer) => {
            stderr += d.toString();
          });
          const timer = setTimeout(() => {
            child.kill();
            resolve({ code: null, stderr: `${stderr}TIMEOUT` });
          }, 10_000);
          child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ code, stderr });
          });
        });
        assert.equal(result.code, 1, 'stub must exit 1');
        assert.ok(result.stderr.includes('stub: refusing to start'), 'stderr captured, not lost');
        assert.ok(!result.stderr.includes('TIMEOUT'), 'must not hang');
      } finally {
        try {
          fs.unlinkSync(stubPath);
        } catch {
          // Best-effort cleanup.
        }
      }
      // And at module level: no config / disabled / no entry all yield
      // null spawn specs — the turn proceeds with the servers that work.
      assert.equal(buildSentrySpawn(null), null);
      assert.equal(await resolveSentryConfigForTurn(''), null);
    });

    await check('live drift: --skills inspect lists exactly the 54 read-only tools, no write tools', async () => {
      const entry = liveEntryPoint();
      if (!entry) {
        // The skip is honest ONLY when the package is genuinely not
        // installed — if it were installed, liveEntryPoint() would
        // have returned it, so a null here for any other reason must
        // fail instead of passing silently.
        assert.equal(resolveSentryEntryPoint(), null, 'live drift skip is only honest when @sentry/mcp-server is not installed');
        skip('live drift --skills inspect: @sentry/mcp-server not installed and no verification copy in /tmp — install is the coordinator step');
        return;
      }
      const env = { SENTRY_AUTH_TOKEN: DUMMY_TOKEN };
      const listed = await listToolsViaStdio('node', [entry, '--skills', 'inspect'], env, 30_000);
      assert.equal(listed.serverVersion, SENTRY_MCP_PACKAGE_VERSION, 'pinned version must be the one listing');
      const listedSet = new Set(listed.names);
      assert.equal(listed.names.length, SENTRY_MCP_INSPECT_TOOLS.length, `expected ${SENTRY_MCP_INSPECT_TOOLS.length} tools, got ${listed.names.length}: ${listed.names.sort().join(',')}`);
      for (const tool of SENTRY_MCP_INSPECT_TOOLS) {
        assert.ok(listedSet.has(tool), `inspect tool missing from live listing: ${tool}`);
      }
      for (const tool of listed.names) {
        assert.ok(
          (SENTRY_MCP_INSPECT_TOOLS as readonly string[]).includes(tool),
          `unexpected tool in live inspect listing: ${tool} — update SENTRY_MCP_INSPECT_TOOLS if the upstream added one deliberately`,
        );
      }
      for (const tool of SENTRY_MCP_WRITE_TOOLS_EXCLUDED_BY_SKILL) {
        assert.ok(!listedSet.has(tool), `write tool leaked into inspect listing: ${tool}`);
      }
      assert.ok(!listed.stderr.includes(DUMMY_TOKEN), 'dummy token must not appear in server stderr');
    });

    await check('live drift: default skill set (no --skills) DOES list the excluded tools — the flag matters', async () => {
      const entry = liveEntryPoint();
      if (!entry) {
        assert.equal(resolveSentryEntryPoint(), null, 'live drift skip is only honest when @sentry/mcp-server is not installed');
        skip('live drift default set: @sentry/mcp-server not installed and no verification copy in /tmp — install is the coordinator step');
        return;
      }
      const listed = await listToolsViaStdio('node', [entry], { SENTRY_AUTH_TOKEN: DUMMY_TOKEN }, 30_000);
      const listedSet = new Set(listed.names);
      assert.equal(listed.names.length, 79, `default set should be 79 tools, got ${listed.names.length}`);
      for (const tool of SENTRY_MCP_WRITE_TOOLS_EXCLUDED_BY_SKILL) {
        assert.ok(listedSet.has(tool), `default set must contain ${tool} (else the --skills inspect flag is not the enforcement)`);
      }
    });
  } finally {
    setMcpConfigDbForTests(null);
    delete process.env.SENTRY_AUTH_TOKEN;
    delete process.env.SENTRY_HOST;
  }

  if (failures.length > 0) {
    console.error(`\ntest-mcp-sentry: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-mcp-sentry: ${String(checks)}/${String(checks)} checks passed`);
  if (skipped.length > 0) {
    console.log(`${String(skipped.length)} skipped (live drift not verified in this run — see SKIP lines above):`);
    for (const note of skipped) console.log(`  - ${note}`);
  }
}

await main();
