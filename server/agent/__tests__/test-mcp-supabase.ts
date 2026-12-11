// Supabase MCP server (slice C) tests.
// Run: npx tsx server/agent/__tests__/test-mcp-supabase.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers the contract slice A integrates against:
//  - the def resolves to a real entry point (node, never npx);
//  - with NO credentials anywhere the server is DISABLED and boot/turn
//    are unaffected (the key test — Supabase is optional);
//  - with stubbed credentials the real server process spawns and lists
//    its tools over stdio (dummy token only — tools/list needs no
//    network and no real Supabase account);
//  - owner-scoping: signed-out / non-owner -> zero mcp_supabase_* tools;
//  - no credential value appears in any log/error output;
//  - the stored access token is encrypted at rest (key-pool helpers);
//  - the write list matches the installed package (live tools/list,
//    writable vs --read-only) so it cannot silently drift;
//  - a doc with explicit read-only + no token is not overridden by
//    env SUPABASE_MCP_ALLOW_WRITES=1 (F5).
//
// No live services: a FakeFirestore stands in for the Admin SDK handle,
// and the spawned server is the installed local package only.

import assert from 'node:assert';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

// Fake Firebase uid (test fixture only — not a real account id).
const UID = 'firebase-uid-test-00000000000000000002';
const OTHER_UID = 'firebase-uid-test-00000000000000000003';

// Test-only encryption key (64 hex chars) — not a real secret.
process.env.KEY_POOL_ENCRYPTION_KEY = 'cc'.repeat(32);
// Start clean: no env credentials unless a check sets them.
delete process.env.SUPABASE_ACCESS_TOKEN;
delete process.env.SUPABASE_PROJECT_REF;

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

const { setMcpConfigDbForTests, writeMcpConfigDoc } = await import('../../mcp/configRoutes.ts');

// NOTE: configRoutes.ts is imported BEFORE servers/supabase.ts here.
// That order used to matter: configRoutes statically imported client,
// closing the cycle configRoutes -> client -> registry ->
// servers/supabase -> configRoutes, and registry spreads
// SUPABASE_MCP_DEF at module-eval time, so importing supabase.ts
// first threw "Cannot access 'SUPABASE_MCP_DEF' before
// initialization". The cycle is now closed at the source —
// configRoutes lazily imports client inside the POST handler — but
// the import order is kept as belt-and-braces.
const {
  SUPABASE_MCP_DEF,
  MCP_SUPABASE_TOOL_PREFIX,
  resolveSupabaseEntryPoint,
  supabaseEntryPointExists,
  readSupabaseMcpConfig,
  writeSupabaseMcpConfig,
  readSupabaseEnvConfig,
  resolveSupabaseConfigForTurn,
  isSupabaseWriteEnabledForTurn,
  SUPABASE_MCP_WRITE_TOOLS,
  SUPABASE_MCP_WRITE_TOOLS_LISTED_WHEN_READ_ONLY,
  isSupabaseWriteTool,
  supabaseMcpState,
  buildSupabaseSpawn,
  buildSupabaseSpawnArgs,
  buildSupabaseSpawnEnv,
  prefixSupabaseToolName,
  scrubSupabaseSecrets,
} = await import('../../mcp/servers/supabase.ts');

const { encryptSecretString, decryptSecretString } = await import('../userKeyPools.ts');

setMcpConfigDbForTests(fakeDb as never);

// Dummy credentials — fixtures only, never a real token.
const DUMMY_TOKEN = 'sbp_dummytesttoken1234567890abcdef';
const DUMMY_REF = 'testref1234567890';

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

/** Minimal JSON-RPC-over-stdio client for the spawned MCP server. */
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
      clientInfo: { name: 'test-mcp-supabase', version: '0.0.0' },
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

async function main(): Promise<void> {
  try {
    await check('def: contract shape (id/name/transport/owner-only/write-capable)', () => {
      assert.equal(SUPABASE_MCP_DEF.id, 'supabase');
      assert.equal(SUPABASE_MCP_DEF.name, 'Supabase');
      assert.equal(SUPABASE_MCP_DEF.transport, 'stdio');
      assert.equal(SUPABASE_MCP_DEF.command, 'node');
      assert.equal(SUPABASE_MCP_DEF.packageName, '@supabase/mcp-server-supabase');
      assert.equal(SUPABASE_MCP_DEF.entry, 'dist/cli.js');
      assert.deepEqual(SUPABASE_MCP_DEF.env, [
        { name: 'SUPABASE_ACCESS_TOKEN', credentialField: 'accessToken', required: true },
      ]);
      assert.equal(SUPABASE_MCP_DEF.readOnly, false);
      assert.equal(SUPABASE_MCP_DEF.requiresAuth, 'supabase');
      assert.equal(SUPABASE_MCP_DEF.defaultEnabled, false);
      assert.equal(SUPABASE_MCP_DEF.ownerOnly, true);
      assert.ok(!(SUPABASE_MCP_DEF.args ?? []).join(' ').includes('npx'), 'never npx');
    });

    await check('def: entry point resolves to a real file, never npx', () => {
      const entry = resolveSupabaseEntryPoint();
      assert.ok(entry, 'entry point must resolve');
      assert.ok(entry!.endsWith('node_modules/@supabase/mcp-server-supabase/dist/cli.js'));
      assert.equal(supabaseEntryPointExists(), true);
      assert.equal(SUPABASE_MCP_DEF.command, 'node');
      // Spawn argv is [entry, ...flags] — the client supplies the entry
      // itself and appends only the flags (registry slices [1:]).
      // H3: --read-only is on by default (readOnly !== false appends
      // it, so a config built without the field is read-only too).
      const args = buildSupabaseSpawnArgs({ enabled: true, accessToken: DUMMY_TOKEN, projectRef: DUMMY_REF, source: 'env' });
      assert.equal(args[0], entry);
      assert.deepEqual(args.slice(1), ['--project-ref', DUMMY_REF, '--read-only']);
      assert.ok(!args.join(' ').includes('npx'), 'never npx');
      const writableArgs = buildSupabaseSpawnArgs({ enabled: true, accessToken: DUMMY_TOKEN, projectRef: DUMMY_REF, readOnly: false, source: 'env' });
      assert.deepEqual(writableArgs.slice(1), ['--project-ref', DUMMY_REF], 'writes enabled: no --read-only flag');
    });

    await check('no credentials: disabled + not-configured, boot/turn unaffected', async () => {
      // Nothing in Firestore, nothing in env — the key test.
      delete process.env.SUPABASE_ACCESS_TOKEN;
      delete process.env.SUPABASE_PROJECT_REF;
      assert.equal(await readSupabaseMcpConfig(UID), null);
      assert.equal(await resolveSupabaseConfigForTurn(UID), null);
      assert.deepEqual(readSupabaseEnvConfig(), { enabled: false, readOnly: true, source: 'none' });
      const state = supabaseMcpState(null);
      assert.equal(state.status, 'not-configured');
      assert.ok(state.reason.includes('not configured'), 'honest reason, no value');
      assert.equal(buildSupabaseSpawn(null), null);
      assert.equal(buildSupabaseSpawn({ enabled: true, source: 'none' }), null);
      // The def itself constructs without throwing and carries no secret.
      assert.ok(JSON.stringify(SUPABASE_MCP_DEF).length > 0);
      assert.ok(!JSON.stringify(SUPABASE_MCP_DEF).includes('sbp_'));
    });

    await check('env defaults: token -> ready; token in env only, never argv', () => {
      process.env.SUPABASE_ACCESS_TOKEN = DUMMY_TOKEN;
      process.env.SUPABASE_PROJECT_REF = DUMMY_REF;
      try {
        const envCfg = readSupabaseEnvConfig();
        assert.equal(envCfg.enabled, true);
        assert.equal(envCfg.accessToken, DUMMY_TOKEN);
        assert.equal(envCfg.projectRef, DUMMY_REF);
        assert.equal(envCfg.source, 'env');
        assert.equal(supabaseMcpState(envCfg).status, 'ready');
        const spec = buildSupabaseSpawn(envCfg);
        assert.ok(spec, 'spawn spec must exist with env credentials');
        assert.equal(spec!.command, 'node');
        assert.ok(spec!.args[0]!.endsWith('dist/cli.js'));
        assert.deepEqual(spec!.args.slice(1), ['--project-ref', DUMMY_REF, '--read-only']);
        assert.equal(spec!.env.SUPABASE_ACCESS_TOKEN, DUMMY_TOKEN);
        assert.ok(
          !spec!.args.join(' ').includes(DUMMY_TOKEN),
          'token must never appear on argv',
        );
        assert.ok(
          !spec!.args.join(' ').includes('--access-token'),
          'token flag must not be used (env only)',
        );
      } finally {
        delete process.env.SUPABASE_ACCESS_TOKEN;
        delete process.env.SUPABASE_PROJECT_REF;
      }
    });

    await check('env defaults: no project ref -> no --project-ref arg', () => {
      process.env.SUPABASE_ACCESS_TOKEN = DUMMY_TOKEN;
      try {
        const spec = buildSupabaseSpawn(readSupabaseEnvConfig());
        assert.ok(spec);
        assert.deepEqual(spec!.args.slice(1), ['--read-only']);
        assert.equal(spec!.env.SUPABASE_ACCESS_TOKEN, DUMMY_TOKEN);
      } finally {
        delete process.env.SUPABASE_ACCESS_TOKEN;
      }
    });

    // H3: read-only is the default everywhere a config is resolved —
    // env, per-user doc, and the write-enable helpers. Writes need
    // the explicit opt-in (doc writeEnabled or
    // SUPABASE_MCP_ALLOW_WRITES=1).
    await check('H3: read-only by default; writes need explicit enable', async () => {
      // No doc yet: the env path governs. A token alone never
      // enables writes; only SUPABASE_MCP_ALLOW_WRITES=1 does.
      process.env.SUPABASE_ACCESS_TOKEN = DUMMY_TOKEN;
      try {
        assert.equal(readSupabaseEnvConfig().readOnly, true);
        assert.equal(await isSupabaseWriteEnabledForTurn(UID), false, 'a token alone must not enable writes');
        process.env.SUPABASE_MCP_ALLOW_WRITES = '1';
        assert.equal(readSupabaseEnvConfig().readOnly, false);
        assert.equal(await isSupabaseWriteEnabledForTurn(UID), true);
      } finally {
        delete process.env.SUPABASE_ACCESS_TOKEN;
        delete process.env.SUPABASE_MCP_ALLOW_WRITES;
      }
      // A stored doc with no write opt-in governs over env: even
      // with ALLOW_WRITES=1, the doc's read-only default wins.
      await writeSupabaseMcpConfig(UID, {
        enabled: true,
        accessToken: DUMMY_TOKEN,
        projectRef: DUMMY_REF,
      });
      process.env.SUPABASE_MCP_ALLOW_WRITES = '1';
      try {
        const doc = fakeDb.store.get(`nexus_users/${UID}/mcp/supabase`) as AnyRecord | undefined;
        assert.ok(doc);
        assert.equal(doc.writeEnabled, undefined, 'the enabled fixture doc has no write opt-in');
        const resolved = await resolveSupabaseConfigForTurn(UID);
        assert.ok(resolved);
        assert.equal(resolved!.readOnly, true);
        assert.ok(buildSupabaseSpawnArgs(resolved!).includes('--read-only'));
        assert.equal(await isSupabaseWriteEnabledForTurn(UID), false, 'a doc without writeEnabled beats the env flag');
      } finally {
        delete process.env.SUPABASE_MCP_ALLOW_WRITES;
      }
      assert.equal(isSupabaseWriteTool('execute_sql'), true);
      assert.equal(isSupabaseWriteTool('apply_migration'), true);
      assert.equal(isSupabaseWriteTool('list_tables'), false);
    });

    // F5: a doc that exists, is enabled, has no stored token and
    // writeEnabled false must stay read-only even when env supplies
    // the token AND SUPABASE_MCP_ALLOW_WRITES=1 is set — the doc's
    // explicit read-only wins; env only supplies the token.
    // Note the mechanism: readMcpCredentialsForSpawn merges env
    // credentials into the read, so the resolved config carries the
    // env token (source stays 'user-config') — what must NOT happen
    // is the env flag flipping readOnly. The fall-through branch in
    // resolveSupabaseConfigForTurn (reached when the credential read
    // fails) used to return the raw env config and discard the doc's
    // readOnly; it now preserves it. This check pins the end-to-end
    // requirement either way.
    await check('F5: doc without token + explicit read-only beats env ALLOW_WRITES=1', async () => {
      // Start from a clean doc: no stored credentials at all.
      fakeDb.store.delete(`nexus_users/${UID}/mcp/supabase`);
      await writeMcpConfigDoc(UID, 'supabase', { enabled: true, writeEnabled: false });
      const stored = fakeDb.store.get(`nexus_users/${UID}/mcp/supabase`) as AnyRecord | undefined;
      assert.ok(stored, 'fixture doc must exist');
      assert.equal(stored!.credentials, undefined, 'fixture doc stores no token');
      assert.equal(stored!.writeEnabled, false, 'fixture doc opts out of writes');
      process.env.SUPABASE_ACCESS_TOKEN = DUMMY_TOKEN;
      process.env.SUPABASE_MCP_ALLOW_WRITES = '1';
      try {
        const read = await readSupabaseMcpConfig(UID);
        assert.ok(read);
        assert.equal(read!.readOnly, true, 'doc writeEnabled false reads as read-only');
        const resolved = await resolveSupabaseConfigForTurn(UID);
        assert.ok(resolved);
        assert.equal(resolved!.accessToken, DUMMY_TOKEN, 'token falls through to env');
        assert.equal(resolved!.readOnly, true, "the doc's writeEnabled: false wins over env ALLOW_WRITES=1");
        assert.equal(await isSupabaseWriteEnabledForTurn(UID), false);
        assert.ok(buildSupabaseSpawnArgs(resolved!).includes('--read-only'));
      } finally {
        delete process.env.SUPABASE_ACCESS_TOKEN;
        delete process.env.SUPABASE_MCP_ALLOW_WRITES;
        // Restore the enabled-with-token config for later checks
        // (delete first: writeMcpConfigDoc merges, and the F5
        // fixture's writeEnabled: false must not linger).
        fakeDb.store.delete(`nexus_users/${UID}/mcp/supabase`);
        await writeSupabaseMcpConfig(UID, {
          enabled: true,
          accessToken: DUMMY_TOKEN,
          projectRef: DUMMY_REF,
        });
      }
    });

    // M3 (audit slice 21): the env-token fall-through must preserve
    // the stored projectRef — the spawn must carry --project-ref for
    // the owner's stored project, not run ref-less (or against the
    // env ref). Reached when the stored token cannot be decrypted
    // while the stored projectRef still can. L2 (audit round 2)
    // tightened the read layer: a stored token that fails to
    // decrypt now reads ABSENT instead of silently filling in from
    // env (readMcpCredentialsForSpawn deletes the field from the
    // merged read), so readSupabaseMcpConfig reports no token —
    // the corrupt stored token no longer masquerades as a
    // user-config token. The resolver's whole-env fall-through
    // then supplies the env token for the spawn while the stored
    // projectRef still overrides the env ref — the end-to-end M3
    // behaviour (spawn carries --project-ref for the stored ref)
    // is unchanged, only the read-time report is honest now.
    await check('M3: doc without usable token + stored projectRef falls through to env token, keeps stored ref', async () => {
      fakeDb.store.delete(`nexus_users/${UID}/mcp/supabase`);
      const encRef = await encryptSecretString(DUMMY_REF);
      fakeDb.store.set(`nexus_users/${UID}/mcp/supabase`, {
        ownerUid: UID,
        serverId: 'supabase',
        schemaVersion: 1,
        enabled: true,
        credentials: { accessToken: 'corrupt-not-json', projectRef: encRef },
        updatedAtMs: Date.now(),
      });
      process.env.SUPABASE_ACCESS_TOKEN = DUMMY_TOKEN;
      process.env.SUPABASE_PROJECT_REF = 'envref00000000000000';
      try {
        const read = await readSupabaseMcpConfig(UID);
        assert.ok(read);
        // L2 (audit round 2): a corrupt stored token reads as
        // absent at read time — it must NOT silently resolve to
        // the env token here; the stored projectRef still
        // decrypts and overrides the env ref.
        assert.equal(read!.accessToken, undefined, 'a corrupt stored token reads absent at read time, not as the env token (L2)');
        assert.equal(read!.projectRef, DUMMY_REF, 'stored projectRef still decrypts and overrides the env ref');
        // R2-P2-S21-L2: a stored-but-undecryptable token must NOT
        // fall through to the env token (silent account
        // substitution) — resolve fails closed.
        const blocked = await resolveSupabaseConfigForTurn(UID);
        assert.equal(blocked?.source, 'none');
        assert.equal(blocked?.accessToken, undefined, 'corrupt stored token must not resolve to env');
        assert.equal(blocked?.credentialsUndecryptable, true);
        // M3 fall-through still applies when NO token was ever
        // stored (only the ref): env token + stored ref governs.
        fakeDb.store.set(`nexus_users/${UID}/mcp/supabase`, {
          ownerUid: UID,
          serverId: 'supabase',
          schemaVersion: 1,
          enabled: true,
          credentials: { projectRef: encRef },
          updatedAtMs: Date.now(),
        });
        const resolved = await resolveSupabaseConfigForTurn(UID);
        assert.ok(resolved);
        assert.equal(resolved!.accessToken, DUMMY_TOKEN, 'token falls through to env');
        assert.equal(resolved!.projectRef, DUMMY_REF, 'stored projectRef governs over the env ref');
        const args = buildSupabaseSpawnArgs(resolved!);
        assert.ok(args.includes('--project-ref'), 'spawn must carry --project-ref');
        assert.equal(args[args.indexOf('--project-ref') + 1], DUMMY_REF);
      } finally {
        delete process.env.SUPABASE_ACCESS_TOKEN;
        delete process.env.SUPABASE_PROJECT_REF;
        fakeDb.store.delete(`nexus_users/${UID}/mcp/supabase`);
        await writeSupabaseMcpConfig(UID, {
          enabled: true,
          accessToken: DUMMY_TOKEN,
          projectRef: DUMMY_REF,
        });
      }
    });

    // H5: a null uid resolves to no config at all — env credentials
    // are never served without a verified identity.
    await check('H5: null uid resolves to null even with env credentials', async () => {
      process.env.SUPABASE_ACCESS_TOKEN = DUMMY_TOKEN;
      try {
        assert.equal(await resolveSupabaseConfigForTurn(null), null);
        assert.equal(await isSupabaseWriteEnabledForTurn(null), false);
      } finally {
        delete process.env.SUPABASE_ACCESS_TOKEN;
      }
    });

    await check('per-user config: write/read round-trips, token encrypted at rest', async () => {
      await writeSupabaseMcpConfig(UID, {
        enabled: true,
        accessToken: DUMMY_TOKEN,
        projectRef: DUMMY_REF,
      });
      const stored = fakeDb.store.get(`nexus_users/${UID}/mcp/supabase`) as AnyRecord | undefined;
      assert.ok(stored, 'doc lands at nexus_users/{uid}/mcp/supabase');
      assert.equal(stored!.ownerUid, UID);
      assert.equal(stored!.serverId, 'supabase');
      assert.equal(stored!.enabled, true);
      const rawJson = JSON.stringify(stored);
      assert.ok(!rawJson.includes(DUMMY_TOKEN), 'plaintext token must never be stored');
      assert.ok(!rawJson.includes(DUMMY_REF), 'plaintext project ref must never be stored');
      // Slice E's store: every credential field is one opaque serialized
      // ciphertext string (encryptSecretString), never a bare object.
      const creds = stored!.credentials as AnyRecord;
      assert.ok(creds && typeof creds.accessToken === 'string', 'token stored as encrypted string');
      assert.ok(creds && typeof creds.projectRef === 'string', 'project ref stored as encrypted string');
      const parsed = JSON.parse(creds.accessToken as string) as AnyRecord;
      assert.ok(typeof parsed.iv === 'string' && typeof parsed.tag === 'string' && typeof parsed.data === 'string');
      const read = await readSupabaseMcpConfig(UID);
      assert.ok(read);
      assert.equal(read!.enabled, true);
      assert.equal(read!.accessToken, DUMMY_TOKEN);
      assert.equal(read!.projectRef, DUMMY_REF);
      assert.equal(read!.source, 'user-config');
      const resolved = await resolveSupabaseConfigForTurn(UID);
      assert.equal(resolved!.accessToken, DUMMY_TOKEN);
      assert.equal(supabaseMcpState(resolved).status, 'ready');
      assert.ok(buildSupabaseSpawn(resolved), 'user config spawns');
    });

    await check('per-user config: disabled doc beats env defaults', async () => {
      process.env.SUPABASE_ACCESS_TOKEN = DUMMY_TOKEN;
      try {
        await writeSupabaseMcpConfig(UID, { enabled: false, accessToken: DUMMY_TOKEN });
        const resolved = await resolveSupabaseConfigForTurn(UID);
        assert.ok(resolved);
        assert.equal(resolved!.enabled, false);
        assert.equal(supabaseMcpState(resolved).status, 'disabled');
        assert.equal(buildSupabaseSpawn(resolved), null);
      } finally {
        delete process.env.SUPABASE_ACCESS_TOKEN;
        // Restore the enabled config for later checks.
        await writeSupabaseMcpConfig(UID, {
          enabled: true,
          accessToken: DUMMY_TOKEN,
          projectRef: DUMMY_REF,
        });
      }
    });

    await check('per-user config: ownerUid mismatch fails closed (R2-P3-L3)', async () => {
      // No doc under the other uid at all.
      assert.equal(await readSupabaseMcpConfig(OTHER_UID), null);
      assert.equal(await resolveSupabaseConfigForTurn(OTHER_UID), null);
      // A doc planted under the other uid but stamped with this uid's
      // ownerUid is tampered — it must fail CLOSED (disabled
      // sentinel, no env fall-through), never served.
      fakeDb.store.set(`nexus_users/${OTHER_UID}/mcp/supabase`, {
        ownerUid: UID,
        serverId: 'supabase',
        schemaVersion: 1,
        enabled: true,
        updatedAtMs: Date.now(),
      });
      const tampered = await readSupabaseMcpConfig(OTHER_UID);
      assert.equal(tampered?.configError, true);
      assert.equal(tampered?.enabled, false);
      assert.equal(tampered?.accessToken, undefined);
      fakeDb.store.delete(`nexus_users/${OTHER_UID}/mcp/supabase`);
      // The owner's own read still works after the probe.
      assert.equal((await readSupabaseMcpConfig(UID))?.accessToken, DUMMY_TOKEN);
    });

    await check('per-user config: invalid token / ref rejected at write', async () => {
      await assert.rejects(() =>
        writeSupabaseMcpConfig(UID, { enabled: true, accessToken: 'not-a-supabase-token' }),
      );
      await assert.rejects(() =>
        writeSupabaseMcpConfig(UID, { enabled: true, accessToken: DUMMY_TOKEN, projectRef: 'BAD REF!' }),
      );
      await assert.rejects(() => writeSupabaseMcpConfig(null, { enabled: true }));
    });

    await check('encryption helpers: round-trip, wrong shape -> null', async () => {
      const enc = await encryptSecretString(DUMMY_TOKEN);
      assert.equal(typeof enc, 'string');
      assert.ok(!enc.includes(DUMMY_TOKEN), 'ciphertext must not contain the token');
      assert.equal(await decryptSecretString(enc), DUMMY_TOKEN);
      assert.equal(await decryptSecretString('not-json'), null);
      assert.equal(await decryptSecretString('{"iv":"x","tag":"y","data":"z"}'), null);
      assert.equal(await decryptSecretString(''), null);
    });

    // Owner gating REMOVED (audit slice 21, L6): the per-server owner
    // gate (isSupabaseMcpAllowedForTurn / supabaseToolNamesForTurn)
    // was dead code in production — turn scoping lives in
    // server/mcp/tools.ts, covered by test-mcp-client.ts. Only the
    // prefix helper remains here.
    await check('tool naming: prefix helper namespaces raw tool names', () => {
      assert.equal(prefixSupabaseToolName('execute_sql'), `${MCP_SUPABASE_TOOL_PREFIX}execute_sql`);
    });

    await check('no credential in logs: scrubber removes token, env assignment, sbp_ shape', () => {
      const dirty = `spawn failed env SUPABASE_ACCESS_TOKEN=${DUMMY_TOKEN} token ${DUMMY_TOKEN} and sbp_abcdef0123456789 rest`;
      const clean = scrubSupabaseSecrets(dirty, [DUMMY_TOKEN]);
      assert.ok(!clean.includes(DUMMY_TOKEN), 'token value must not survive scrubbing');
      assert.ok(!clean.includes('sbp_abcdef0123456789'), 'sbp_ shape must not survive');
      assert.ok(clean.includes('[redacted]'));
      assert.ok(clean.includes('spawn failed env'), 'non-secret text preserved');
      assert.equal(scrubSupabaseSecrets('nothing secret here', [DUMMY_TOKEN]), 'nothing secret here');
    });

    await check('stubbed credentials: real server spawns and lists tools over stdio', async () => {
      const spec = buildSupabaseSpawn({
        enabled: true,
        accessToken: DUMMY_TOKEN,
        projectRef: DUMMY_REF,
        source: 'env',
      });
      assert.ok(spec, 'spawn spec must exist for the stubbed config');
      // Generous timeout: the VM is heavily loaded and cold-starting the
      // server took ~14s in a scratch probe.
      const { names, stderr } = await listToolsViaStdio(spec!.command, spec!.args, spec!.env, 90000);
      assert.ok(names.length > 0, 'server must list tools');
      assert.ok(names.includes('execute_sql'), 'write-capable execute_sql present');
      assert.ok(names.includes('list_tables'), 'list_tables present');
      assert.ok(!stderr.includes(DUMMY_TOKEN), 'server stderr must never contain the token');
      // The registry prefix is applied by slice A, not the server: the
      // raw names are unprefixed, the prefixed form carries the
      // mcp_supabase_ prefix on every tool.
      const prefixed = names.map(prefixSupabaseToolName);
      assert.equal(prefixed.length, names.length);
      assert.ok(prefixed.every((n) => n.startsWith(MCP_SUPABASE_TOOL_PREFIX)), 'every prefixed name must carry the prefix');
    });

    // F1 (drift-proof): the write list must match the installed
    // package. Spawn the real server twice with a dummy token (no
    // --project-ref, so the listing is the full tool set) — once
    // writable, once --read-only. Every tool the server hides in
    // read-only mode is a write tool and must be in the list; every
    // entry in the list must be a real tool the server exposes, and
    // the only list entries the server still shows in read-only mode
    // are execute_sql / run_notebook (the site gate is their only
    // backstop). A future package version that adds, renames or
    // drops a write tool fails this check instead of silently
    // drifting the gate. No project-ref: the pinned listing (28
    // tools) is a subset of the full one (37), so the full listing
    // is the one to compare against.
    await check('F1: write list matches the installed package (live listing)', async () => {
      const entry = resolveSupabaseEntryPoint();
      assert.ok(entry, 'entry point must resolve');
      const writable = await listToolsViaStdio('node', [entry!], { SUPABASE_ACCESS_TOKEN: DUMMY_TOKEN }, 90000);
      const readOnly = await listToolsViaStdio('node', [entry!, '--read-only'], { SUPABASE_ACCESS_TOKEN: DUMMY_TOKEN }, 90000);
      const writableSet = new Set(writable.names);
      const readOnlySet = new Set(readOnly.names);
      assert.ok(writable.names.length > 0, 'writable listing must not be empty');
      assert.ok(readOnly.names.length > 0, 'read-only listing must not be empty');
      assert.ok(readOnly.names.length < writable.names.length, 'read-only mode must hide some tools');
      const serverHiddenWrites = writable.names.filter((n) => !readOnlySet.has(n));
      assert.ok(serverHiddenWrites.length > 0, 'the server must hide some write tools in read-only mode');
      for (const name of serverHiddenWrites) {
        assert.equal(
          isSupabaseWriteTool(name),
          true,
          `server-hidden write tool ${name} must be in SUPABASE_MCP_WRITE_TOOLS`,
        );
      }
      // execute_sql / run_notebook are still listed in read-only
      // mode — the server never throws for them — so they are the
      // only list entries allowed outside the server-hidden set.
      for (const name of SUPABASE_MCP_WRITE_TOOLS_LISTED_WHEN_READ_ONLY) {
        assert.ok(
          readOnlySet.has(name),
          `${name} must still be listed by the server in read-only mode (else it belongs in the server-hidden set)`,
        );
        assert.equal(
          isSupabaseWriteTool(name),
          true,
          `${name} must stay in the write list — the site gate is its only backstop`,
        );
      }
      for (const name of SUPABASE_MCP_WRITE_TOOLS) {
        assert.ok(
          writableSet.has(name),
          `${name} is not a tool the installed server exposes — stale or phantom entry`,
        );
        assert.ok(
          !readOnlySet.has(name) || SUPABASE_MCP_WRITE_TOOLS_LISTED_WHEN_READ_ONLY.includes(name),
          `${name} is listed by the server in read-only mode but is not a known gate-only exception`,
        );
      }
    });
  } finally {
    setMcpConfigDbForTests(null);
    delete process.env.SUPABASE_ACCESS_TOKEN;
    delete process.env.SUPABASE_PROJECT_REF;
  }

  if (failures.length > 0) {
    console.error(`\ntest-mcp-supabase: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-mcp-supabase: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
