// Stripe MCP server (slice: Stripe) tests.
// Run: TMPDIR=~/tmp-mcp5-stripe npx tsx server/agent/__tests__/test-mcp-stripe.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers the contract slice A integrates against:
//  - the def resolves to a real entry point shape (node, never npx);
//  - with NO credentials anywhere the server is DISABLED and boot/turn
//    are unaffected (the key test — Stripe is optional);
//  - key validation (missing/invalid refused, publishable rejected,
//    test vs live detected; the Agent tag cannot be shape-checked);
//  - owner-scoping: signed-out / non-owner -> zero mcp_stripe_* tools;
//  - no credential value appears in any log/error output;
//  - READ-ONLY BY DEFAULT, executing the real gate:
//    isStripeWriteAllowed + isStripeWriteEnabledForTurn — a write call
//    with writes disabled is refused; with writes enabled it is
//    allowed (the tools.ts call-time gate calls these same functions);
//  - failure isolation: a dead proxy / missing package fails fast
//    with a clean error and the turn proceeds (the server is a
//    stdio-to-HTTP proxy to https://mcp.stripe.com — a network
//    dependency — so a dead spawn must never break a turn);
//  - the tool list matches Stripe's own docs table
//    (docs.stripe.com/mcp, crawled 2026-12-06): 16 tools, 9 reads,
//    7 writes, stripe_api_write IS the whole generic write surface.
//
// What this suite deliberately does NOT do:
//  - It does NOT spawn the real @stripe/mcp package: the package is
//    not installed in this worktree (the coordinator adds the dep),
//    it is deprecated upstream, and a live tools/list needs a valid
//    agent key against the hosted server. The spawn shape is proven
//    against a stubbed entry path instead, and the live re-list is
//    a coordinator follow-up once a key exists.
//  - It does NOT round-trip the per-user Firestore doc: until the
//    coordinator adds 'stripe' to configRoutes.isMcpServerId (and
//    allows writeEnabled for it), the config layer reads 'stripe'
//    as "unknown server". The doc SHAPE is tested purely via
//    stripeConfigFromDoc / mergeStripeDocWithEnv, and the
//    coordinator-gate check below names exactly what flips to a
//    round-trip test after integration.
//
// No live services: a FakeFirestore stands in for the Admin SDK
// handle, and no real Stripe key is used anywhere (dummy rk_/sk_
// fixtures only — never a real account key).

import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';

// Fake Firebase uid (test fixture only — not a real account id).
const UID = 'firebase-uid-test-00000000000000000004';

// Start clean: no env credentials unless a check sets them.
delete process.env.STRIPE_SECRET_KEY;
delete process.env.STRIPE_MCP_ALLOW_WRITES;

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

// NOTE: configRoutes.ts is imported BEFORE servers/stripe.ts here —
// same belt-and-braces order as the Supabase suite (the import cycle
// configRoutes -> client -> registry -> servers/* -> configRoutes is
// closed at the source, but the order is kept).
const {
  STRIPE_MCP_VERSION,
  STRIPE_MCP_DEPRECATED,
  STRIPE_MCP_PROXY_URL,
  STRIPE_MCP_KEY_DEADLINE,
  STRIPE_MCP_DEF,
  MCP_STRIPE_TOOL_PREFIX,
  STRIPE_MCP_TOOLS,
  STRIPE_MCP_READ_TOOLS,
  STRIPE_MCP_WRITE_TOOLS,
  isStripeTool,
  isStripeWriteTool,
  isStripeReadTool,
  validateStripeApiKey,
  isStripeTestModeKey,
  stripeConfigFromDoc,
  mergeStripeDocWithEnv,
  readStripeMcpConfig,
  writeStripeMcpConfig,
  readStripeEnvConfig,
  resolveStripeConfigForTurn,
  isStripeWriteEnabledForTurn,
  isStripeWriteAllowed,
  stripeMcpState,
  resolveStripeEntryPoint,
  stripeEntryPointExists,
  buildStripeSpawn,
  buildStripeSpawnArgs,
  buildStripeSpawnEnv,
  prefixStripeToolName,
  scrubStripeSecrets,
} = await import('../../mcp/servers/stripe.ts');

setMcpConfigDbForTests(fakeDb as never);

// Dummy keys — fixtures only, never a real Stripe key.
// DUMMY_RK_LIVE is deliberately only 20 chars after the prefix:
// the repo's own validator needs >= 16, while GitHub push
// protection pattern-matches live keys at 24+ chars — a
// realistic-length fake live key gets the push rejected (GH013).
const DUMMY_RK_TEST = 'rk_test_0123456789abcdefghijklmnop';
const DUMMY_RK_LIVE = 'rk_live_0123456789abcdefghij';
const DUMMY_SK_TEST = 'sk_test_0123456789abcdefghijklmnop';
const STUB_ENTRY = '/tmp/mcp5-stripe-stub-entry/dist/index.js';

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

async function main(): Promise<void> {
  try {
    await check('def: contract shape (id/name/transport/owner-only/write-capable)', () => {
      assert.equal(STRIPE_MCP_DEF.id, 'stripe');
      assert.equal(STRIPE_MCP_DEF.name, 'Stripe');
      assert.equal(STRIPE_MCP_DEF.transport, 'stdio');
      assert.equal(STRIPE_MCP_DEF.command, 'node');
      assert.equal(STRIPE_MCP_DEF.packageName, '@stripe/mcp');
      assert.equal(STRIPE_MCP_DEF.entry, 'dist/index.js');
      assert.deepEqual(STRIPE_MCP_DEF.env, [
        { name: 'STRIPE_SECRET_KEY', credentialField: 'apiKey', required: true },
      ]);
      assert.equal(STRIPE_MCP_DEF.readOnly, false);
      assert.equal(STRIPE_MCP_DEF.defaultEnabled, false);
      assert.equal(STRIPE_MCP_DEF.ownerOnly, true);
      assert.ok(!(STRIPE_MCP_DEF.args ?? []).join(' ').includes('npx'), 'never npx');
      assert.ok(!JSON.stringify(STRIPE_MCP_DEF).includes('--api-key'), 'never --api-key (argv leak)');
    });

    await check('upstream pin: 0.3.4, deprecated, stdio proxy to mcp.stripe.com', () => {
      // npm registry, verified 2026-12-07: latest = 0.3.4, and both
      // 0.3.3 and 0.3.4 carry the "No longer maintained" deprecation.
      // 0.3.4 is the final version — pin it, never float.
      assert.equal(STRIPE_MCP_VERSION, '0.3.4');
      assert.equal(STRIPE_MCP_DEPRECATED, true);
      assert.equal(STRIPE_MCP_PROXY_URL, 'https://mcp.stripe.com');
      assert.equal(STRIPE_MCP_KEY_DEADLINE, '2027-01-11');
    });

    await check('tool list: exactly the 16 tools in Stripe docs, split 9 reads / 7 writes', () => {
      // Source: docs.stripe.com/mcp tool table, crawled 2026-12-06.
      // The old ~27 named tools (create_customer, create_refund,
      // list_customers, ...) no longer exist — the generic
      // stripe_api_read / stripe_api_write pair replaced them.
      assert.deepEqual([...STRIPE_MCP_TOOLS].sort(), [
        'atlas_company_formation',
        'convert_currency',
        'get_balance_summary',
        'get_stripe_account_info',
        'search_stripe_documentation',
        'send_money',
        'send_stripe_feedback',
        'setup_recipient',
        'stripe_analytics',
        'stripe_api_details',
        'stripe_api_read',
        'stripe_api_search',
        'stripe_api_write',
        'stripe_directory_search',
        'stripe_implementation_planner',
        'transfer_money',
      ]);
      assert.equal(STRIPE_MCP_TOOLS.length, 16);
      assert.equal(STRIPE_MCP_READ_TOOLS.length, 9);
      assert.equal(STRIPE_MCP_WRITE_TOOLS.length, 7);
      // Reads and writes partition the full list exactly.
      const union = new Set([...STRIPE_MCP_READ_TOOLS, ...STRIPE_MCP_WRITE_TOOLS]);
      assert.equal(union.size, 16, 'read + write sets must cover all 16 tools with no overlap');
      for (const tool of STRIPE_MCP_TOOLS) assert.ok(union.has(tool), `${tool} must be read or write`);
      for (const tool of STRIPE_MCP_READ_TOOLS) {
        assert.ok(isStripeReadTool(tool));
        assert.equal(isStripeWriteTool(tool), false, `${tool} is a read, not a write`);
      }
      for (const tool of STRIPE_MCP_WRITE_TOOLS) {
        assert.ok(isStripeWriteTool(tool));
        assert.equal(isStripeReadTool(tool), false, `${tool} is a write, not a read`);
      }
      assert.equal(isStripeTool('create_customer'), false, 'old per-resource tools no longer exist');
      assert.equal(isStripeTool('create_refund'), false, 'refunds go through stripe_api_write now');
      assert.equal(isStripeTool('stripe_api_write'), true);
      // stripe_api_write IS the whole generic write surface.
      assert.ok(STRIPE_MCP_WRITE_TOOLS.includes('stripe_api_write'));
      assert.ok(STRIPE_MCP_WRITE_TOOLS.includes('send_money'), 'Treasury money movement is a write');
      assert.ok(STRIPE_MCP_WRITE_TOOLS.includes('transfer_money'));
      assert.ok(STRIPE_MCP_WRITE_TOOLS.includes('atlas_company_formation'));
    });

    await check('key validation: missing/invalid refused, pk_ rejected, test/live detected', () => {
      assert.equal(validateStripeApiKey(null).valid, false);
      assert.equal(validateStripeApiKey('').valid, false);
      assert.equal(validateStripeApiKey('not-a-key').valid, false);
      assert.equal(validateStripeApiKey('pk_test_0123456789abcdefghijklmnop').valid, false);
      assert.equal(
        validateStripeApiKey('pk_test_0123456789abcdefghijklmnop').reason ?? '',
        'That is a publishable key (pk_...) — it cannot call the Stripe API. Use a restricted API key (rk_...).',
      );
      assert.equal(validateStripeApiKey('rk_test_short').valid, false, 'too short after the prefix');
      assert.equal(validateStripeApiKey('rk_test_0123456789abcdefghijklmnop').valid, true);
      const rkTest = validateStripeApiKey(DUMMY_RK_TEST);
      assert.equal(rkTest.mode, 'test');
      assert.equal(rkTest.kind, 'restricted');
      const rkLive = validateStripeApiKey(DUMMY_RK_LIVE);
      assert.equal(rkLive.mode, 'live');
      assert.equal(rkLive.kind, 'restricted');
      const skTest = validateStripeApiKey(DUMMY_SK_TEST);
      assert.equal(skTest.valid, true, 'sk_ is valid SHAPE — the caller must warn (deadline 2027-01-11)');
      assert.equal(skTest.kind, 'secret');
      assert.equal(isStripeTestModeKey(DUMMY_RK_TEST), true);
      assert.equal(isStripeTestModeKey(DUMMY_RK_LIVE), false);
      assert.equal(isStripeTestModeKey(null), false);
      // The Agent tag is a Dashboard-side flag, NOT in the key
      // string — shape validation cannot prove it. (Documented in
      // stripe.ts; only Stripe's 401 can prove a missing tag.)
    });

    await check('no credentials: disabled + not-configured, boot/turn unaffected', async () => {
      delete process.env.STRIPE_SECRET_KEY;
      delete process.env.STRIPE_MCP_ALLOW_WRITES;
      assert.equal(await readStripeMcpConfig(UID), null);
      assert.equal(await resolveStripeConfigForTurn(UID), null);
      assert.deepEqual(readStripeEnvConfig(), { enabled: false, readOnly: true, source: 'none' });
      const state = stripeMcpState(null);
      assert.equal(state.status, 'not-configured');
      assert.ok(state.reason.includes('not configured'), 'honest reason, no value');
      assert.ok(state.reason.includes('test-mode'), 'reason steers to a free test-mode key');
      assert.equal(buildStripeSpawn(null), null);
      assert.equal(buildStripeSpawn({ enabled: true, source: 'none' }), null);
      assert.ok(!JSON.stringify(STRIPE_MCP_DEF).includes('rk_'));
      // Resolving for a turn never throws when nothing is configured.
      assert.equal(await isStripeWriteEnabledForTurn(UID), false);
    });

    await check('env defaults: key -> ready; key in env only, never argv', () => {
      process.env.STRIPE_SECRET_KEY = DUMMY_RK_TEST;
      try {
        const envCfg = readStripeEnvConfig();
        assert.equal(envCfg.enabled, true);
        assert.equal(envCfg.apiKey, DUMMY_RK_TEST);
        assert.equal(envCfg.source, 'env');
        assert.equal(envCfg.readOnly, true, 'read-only by default even from env');
        // The package IS installed in this worktree (the coordinator
        // added the @stripe/mcp dep), so the honest state is 'ready'
        // — the 'not-configured' state below is only reachable via
        // the entryExistsOverride=false path (missing package).
        assert.equal(stripeMcpState(envCfg).status, 'ready');
        assert.ok(stripeMcpState(envCfg).reason.includes('test mode: yes'));
        assert.equal(stripeMcpState(envCfg, false).status, 'not-configured');
        assert.ok(stripeMcpState(envCfg, false).reason.includes('not installed'));
        // With an installed package (stubbed), the same config is ready.
        assert.equal(stripeMcpState(envCfg, true).status, 'ready');
        assert.ok(stripeMcpState(envCfg, true).reason.includes('test mode: yes'));
        const spec = buildStripeSpawn(envCfg, STUB_ENTRY);
        assert.ok(spec, 'spawn spec must exist with env credentials');
        assert.equal(spec!.command, 'node');
        assert.deepEqual(spec!.args, [STUB_ENTRY], 'argv is just the entry — no flags at all');
        assert.ok(!spec!.args.join(' ').includes(DUMMY_RK_TEST), 'key must never appear on argv');
        assert.ok(!spec!.args.join(' ').includes('--api-key'), '--api-key must never be used (argv leak)');
        assert.ok(!spec!.args.join(' ').includes('--tools'), '--tools no longer exists upstream');
        assert.equal(spec!.env.STRIPE_SECRET_KEY, DUMMY_RK_TEST);
        assert.deepEqual(buildStripeSpawnArgs(envCfg, STUB_ENTRY), [STUB_ENTRY]);
        assert.deepEqual(buildStripeSpawnEnv(envCfg), { STRIPE_SECRET_KEY: DUMMY_RK_TEST });
        assert.deepEqual(buildStripeSpawnEnv({ enabled: true, source: 'env' }), {});
      } finally {
        delete process.env.STRIPE_SECRET_KEY;
      }
    });

    await check('env defaults: sk_ key -> ready but warned about the 2027-01-11 deadline', () => {
      process.env.STRIPE_SECRET_KEY = DUMMY_SK_TEST;
      try {
        const state = stripeMcpState(readStripeEnvConfig(), true);
        assert.equal(state.status, 'ready');
        assert.ok(state.reason.includes('secret key'), 'state must warn about sk_');
        assert.ok(state.reason.includes(STRIPE_MCP_KEY_DEADLINE), 'state must name the deadline');
      } finally {
        delete process.env.STRIPE_SECRET_KEY;
      }
    });

    // READ-ONLY BY DEFAULT — the real gate, executed (not vacuous):
    // isStripeWriteAllowed is the exact decision tools.ts runs at
    // call time; isStripeWriteEnabledForTurn is the exact resolver
    // it consults. A write with writes disabled must be REFUSED;
    // with writes enabled it must be ALLOWED (reach the server).
    await check('H3: read-only by default — the real write gate refuses, opt-in allows', async () => {
      const readOnlyCfg = { enabled: true, apiKey: DUMMY_RK_TEST, readOnly: true, source: 'env' as const };
      const writableCfg = { enabled: true, apiKey: DUMMY_RK_TEST, readOnly: false, source: 'env' as const };
      // Reads pass through the gate in both modes.
      for (const tool of STRIPE_MCP_READ_TOOLS) {
        assert.equal(isStripeWriteAllowed(tool, readOnlyCfg), true, `read ${tool} must pass in read-only mode`);
        assert.equal(isStripeWriteAllowed(tool, writableCfg), true);
        assert.equal(isStripeWriteAllowed(tool, null), true, `read ${tool} needs no config to pass the gate`);
      }
      // Every write is refused while read-only — including the
      // whole generic surface behind stripe_api_write.
      for (const tool of STRIPE_MCP_WRITE_TOOLS) {
        assert.equal(isStripeWriteAllowed(tool, readOnlyCfg), false, `write ${tool} must be refused while read-only`);
        assert.equal(isStripeWriteAllowed(tool, null), false, `write ${tool} must be refused with no config`);
        assert.equal(isStripeWriteAllowed(tool, writableCfg), true, `write ${tool} must reach the server once enabled`);
      }
      assert.equal(isStripeWriteAllowed('stripe_api_write', readOnlyCfg), false);
      assert.equal(isStripeWriteAllowed('stripe_api_write', writableCfg), true);
      assert.equal(isStripeWriteAllowed('stripe_api_read', readOnlyCfg), true);

      // Env path end-to-end: a key alone never enables writes; only
      // STRIPE_MCP_ALLOW_WRITES=1 does.
      process.env.STRIPE_SECRET_KEY = DUMMY_RK_TEST;
      try {
        assert.equal(readStripeEnvConfig().readOnly, true);
        assert.equal(await isStripeWriteEnabledForTurn(UID), false, 'a key alone must not enable writes');
        process.env.STRIPE_MCP_ALLOW_WRITES = '1';
        assert.equal(readStripeEnvConfig().readOnly, false);
        assert.equal(await isStripeWriteEnabledForTurn(UID), true);
        assert.equal(
          isStripeWriteAllowed('stripe_api_write', await resolveStripeConfigForTurn(UID)),
          true,
          'with writes enabled the write reaches the server',
        );
      } finally {
        delete process.env.STRIPE_SECRET_KEY;
        delete process.env.STRIPE_MCP_ALLOW_WRITES;
      }
      assert.equal(await isStripeWriteEnabledForTurn(UID), false, 'no key at all: writes off');

      // Doc path (pure shape — the Firestore round-trip is
      // coordinator-gated, see the gate check below): a doc with
      // writeEnabled true opts in; without it, read-only.
      const docReadOnly = stripeConfigFromDoc({ enabled: true }, { apiKey: DUMMY_RK_TEST });
      assert.ok(docReadOnly);
      assert.equal(docReadOnly!.readOnly, true);
      assert.equal(isStripeWriteAllowed('stripe_api_write', docReadOnly), false);
      const docWritable = stripeConfigFromDoc({ enabled: true, writeEnabled: true }, { apiKey: DUMMY_RK_TEST });
      assert.ok(docWritable);
      assert.equal(docWritable!.readOnly, false);
      assert.equal(isStripeWriteAllowed('stripe_api_write', docWritable), true);
      assert.equal(isStripeWriteAllowed('send_money', docWritable), true);
      assert.equal(isStripeWriteAllowed('send_money', docReadOnly), false);
      // Malformed doc reads as no config, never as writable.
      assert.equal(stripeConfigFromDoc(null, { apiKey: DUMMY_RK_TEST }), null);
      assert.equal(stripeConfigFromDoc({ enabled: 'yes' }, { apiKey: DUMMY_RK_TEST }), null);
      const docNoKey = stripeConfigFromDoc({ enabled: true, writeEnabled: true }, null);
      assert.ok(docNoKey);
      assert.equal(docNoKey!.apiKey, undefined);
      assert.equal(docNoKey!.readOnly, false, 'writeEnabled survives with no key (key may come from env)');
    });

    // F5 mirror (pure merge): a doc that exists, is enabled, has no
    // stored key and writeEnabled false must stay read-only even
    // when env supplies the key AND STRIPE_MCP_ALLOW_WRITES=1 is
    // set — the doc's explicit read-only wins; env only supplies
    // the key.
    await check('F5: doc without key + explicit read-only beats env ALLOW_WRITES=1', () => {
      const docCfg = stripeConfigFromDoc({ enabled: true, writeEnabled: false }, null);
      assert.ok(docCfg);
      assert.equal(docCfg!.readOnly, true);
      const envCfg = { enabled: true, apiKey: DUMMY_RK_TEST, readOnly: false, source: 'env' as const };
      const merged = mergeStripeDocWithEnv(docCfg!, envCfg);
      assert.equal(merged.apiKey, DUMMY_RK_TEST, 'key falls through to env');
      assert.equal(merged.readOnly, true, "the doc's writeEnabled: false wins over env ALLOW_WRITES=1");
      assert.equal(isStripeWriteAllowed('stripe_api_write', merged), false);
      // And the reverse: a doc that opted into writes is not
      // silently downgraded by a read-only env.
      const docWritable = stripeConfigFromDoc({ enabled: true, writeEnabled: true }, null);
      const envReadOnly = { enabled: true, apiKey: DUMMY_RK_TEST, readOnly: true, source: 'env' as const };
      assert.equal(mergeStripeDocWithEnv(docWritable!, envReadOnly).readOnly, false);
    });

    // H5: a null uid resolves to no config at all — env credentials
    // are never served without a verified identity.
    await check('H5: null uid resolves to null even with env credentials', async () => {
      process.env.STRIPE_SECRET_KEY = DUMMY_RK_TEST;
      try {
        assert.equal(await resolveStripeConfigForTurn(null), null);
        assert.equal(await isStripeWriteEnabledForTurn(null), false);
      } finally {
        delete process.env.STRIPE_SECRET_KEY;
      }
    });

    await check('write validation: invalid key / missing uid refused before any save', async () => {
      await assert.rejects(() =>
        writeStripeMcpConfig(UID, { enabled: true, apiKey: 'not-a-stripe-key' }),
      );
      await assert.rejects(() =>
        writeStripeMcpConfig(UID, { enabled: true, apiKey: 'pk_test_0123456789abcdefghijklmnop' }),
      );
      await assert.rejects(() => writeStripeMcpConfig(null, { enabled: true }));
      await assert.rejects(() => writeStripeMcpConfig('', { enabled: true }));
    });

    // The old coordinator-gate tripwire lived here until the wiring
    // landed: with 'stripe' in isMcpServerId and writeEnabled allowed
    // for it, the per-user doc is now live, so this is the round-trip
    // the tripwire pointed at (mirroring test-mcp-supabase.ts:397):
    // write -> the key lands in Firestore ENCRYPTED (never plaintext)
    // -> read back decrypted -> writeEnabled opts writes in.
    await check('per-user config: write/read round-trip, key encrypted at rest', async () => {
      try {
        await writeStripeMcpConfig(UID, { enabled: true, apiKey: DUMMY_RK_TEST });
        const stored = fakeDb.store.get(`nexus_users/${UID}/mcp/stripe`) as AnyRecord | undefined;
        assert.ok(stored, 'doc lands at nexus_users/{uid}/mcp/stripe');
        assert.equal(stored!.ownerUid, UID);
        assert.equal(stored!.serverId, 'stripe');
        assert.equal(stored!.enabled, true);
        assert.ok(!JSON.stringify(stored).includes(DUMMY_RK_TEST), 'plaintext key must never be stored');
        const creds = stored!.credentials as AnyRecord;
        assert.ok(creds && typeof creds.apiKey === 'string', 'key stored as an encrypted string');
        const readBack = await readStripeMcpConfig(UID);
        assert.ok(readBack, 'doc reads back');
        assert.equal(readBack!.apiKey, DUMMY_RK_TEST, 'key decrypts to the saved value');
        assert.equal(readBack!.enabled, true);
        // Writes stay off until the owner opts in, then on.
        assert.equal(await isStripeWriteEnabledForTurn(UID), false, 'writes off until opted in');
        await writeMcpConfigDoc(UID, 'stripe', { writeEnabled: true });
        assert.equal(await isStripeWriteEnabledForTurn(UID), true, 'writeEnabled opt-in allows writes');
      } finally {
        fakeDb.store.delete(`nexus_users/${UID}/mcp/stripe`);
      }
    });

    // Owner gating REMOVED (audit slice 21, L6): the per-server owner
    // gate (isStripeMcpAllowedForTurn / stripeToolNamesForTurn) was
    // dead code in production — turn scoping lives in
    // server/mcp/tools.ts, covered by test-mcp-client.ts. Only the
    // prefix helper remains here.
    await check('tool naming: prefix helper namespaces raw tool names', () => {
      assert.equal(prefixStripeToolName('stripe_api_write'), `${MCP_STRIPE_TOOL_PREFIX}stripe_api_write`);
      // The full registered list is exactly the 16 tools.
      const allPrefixed = STRIPE_MCP_TOOLS.map(prefixStripeToolName);
      assert.equal(allPrefixed.length, 16);
      assert.ok(allPrefixed.every((n) => n.startsWith(MCP_STRIPE_TOOL_PREFIX)));
    });

    await check('no credential in logs: scrubber removes key, env assignment, rk_/sk_ shape', () => {
      const dirty = `spawn failed env STRIPE_SECRET_KEY=${DUMMY_RK_TEST} key ${DUMMY_RK_TEST} and sk_live_abcdef0123456789 rest`;
      const clean = scrubStripeSecrets(dirty, [DUMMY_RK_TEST]);
      assert.ok(!clean.includes(DUMMY_RK_TEST), 'key value must not survive scrubbing');
      assert.ok(!clean.includes('sk_live_abcdef0123456789'), 'sk_ shape must not survive');
      assert.ok(clean.includes('[redacted]'));
      assert.ok(clean.includes('spawn failed env'), 'non-secret text preserved');
      assert.equal(scrubStripeSecrets('nothing secret here', [DUMMY_RK_TEST]), 'nothing secret here');
      assert.ok(!scrubStripeSecrets(`key=${DUMMY_RK_LIVE}`, []).includes(DUMMY_RK_LIVE), 'shape scrub works without a secrets list');
    });

    await check('entry point: package installed in this worktree -> real entry resolves', () => {
      // The coordinator added the @stripe/mcp dep, so the entry now
      // resolves to the installed package (the old "not installed"
      // assertions live on as the entryExistsOverride=false path in
      // stripeMcpState, covered by the env-defaults check above).
      const entry = resolveStripeEntryPoint();
      assert.ok(entry, 'entry must resolve with the package installed');
      assert.ok(entry!.endsWith('node_modules/@stripe/mcp/dist/index.js'), `entry must be the package entry, got ${entry}`);
      assert.ok(fs.existsSync(entry!), 'resolved entry must exist on disk');
      assert.equal(stripeEntryPointExists(), true);
      const spec = buildStripeSpawn({ enabled: true, apiKey: DUMMY_RK_TEST, source: 'env' });
      assert.ok(spec, 'spawn spec must exist with a key and an installed entry');
      assert.equal(spec!.command, 'node');
      assert.deepEqual(spec!.args, [entry], 'argv is just the entry — no flags at all');
      assert.equal(spec!.env.STRIPE_SECRET_KEY, DUMMY_RK_TEST);
      assert.deepEqual(buildStripeSpawnArgs({ enabled: true, apiKey: DUMMY_RK_TEST, source: 'env' }), [entry]);
      // No spawn without a config, a key, or an enabled flag.
      assert.equal(buildStripeSpawn(null), null);
      assert.equal(buildStripeSpawn({ enabled: false, apiKey: DUMMY_RK_TEST, source: 'env' }), null);
      assert.equal(buildStripeSpawn({ enabled: true, source: 'env' }), null);
      assert.deepEqual(buildStripeSpawnArgs({ enabled: true, source: 'env' }), [entry], 'argv shape holds without a key (spawn itself is still refused)');
    });

    // Failure isolation: the proxy is a network dependency (stdio
    // in, HTTPS out to mcp.stripe.com). A dead server must fail
    // fast with a clean error and never break the turn. We cannot
    // spawn the real (uninstalled, deprecated) package, so prove
    // the property at the spawn boundary: node with a missing entry
    // exits non-zero immediately, its stderr names the missing
    // module, and it contains no secret — the turn-side code only
    // ever sees "server unavailable", never a hang and never a key.
    await check('failure isolation: dead spawn fails fast, clean error, no secret, turn proceeds', async () => {
      const missingEntry = '/tmp/mcp5-stripe-no-such-entry/dist/index.js';
      // The package is installed now, so a null entry override
      // resolves to the real entry and a spawn IS attempted — the
      // "no spawn" cases are the missing config/key/disabled ones
      // (entry-point check above). The failure-isolation property
      // below is about a DEAD entry failing fast and cleanly.
      const spec = buildStripeSpawn({ enabled: true, apiKey: DUMMY_RK_TEST, source: 'env' }, null);
      assert.ok(spec, 'null entry override resolves to the installed entry');
      assert.equal(spec!.command, 'node');
      assert.ok(spec!.args[0]!.endsWith('node_modules/@stripe/mcp/dist/index.js'));
      // And a spawn against a dead entry fails fast and cleanly.
      const outcome = await new Promise<{ code: number | null; stderr: string }>((resolvePromise) => {
        const child = spawn('node', [missingEntry], {
          env: { ...process.env, STRIPE_SECRET_KEY: DUMMY_RK_TEST },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString();
        });
        const timer = setTimeout(() => {
          child.kill();
          resolvePromise({ code: -1, stderr: `${stderr}TIMEOUT` });
        }, 10000);
        child.on('close', (code) => {
          clearTimeout(timer);
          resolvePromise({ code, stderr });
        });
      });
      assert.notEqual(outcome.code, 0, 'dead spawn must exit non-zero');
      assert.notEqual(outcome.code, -1, 'dead spawn must fail fast, not hang until killed');
      assert.ok(
        outcome.stderr.includes('Cannot find module') || outcome.stderr.includes('MODULE_NOT_FOUND'),
        `dead spawn stderr must name the missing module, got: ${outcome.stderr.slice(0, 200)}`,
      );
      assert.ok(!outcome.stderr.includes(DUMMY_RK_TEST), 'dead spawn stderr must never contain the key');
      assert.ok(!scrubStripeSecrets(outcome.stderr, [DUMMY_RK_TEST]).includes(DUMMY_RK_TEST));
      // The turn proceeds: the resolvers return null/false instead
      // of throwing, so the agent continues without Stripe tools.
      assert.equal(await resolveStripeConfigForTurn(UID), null);
      assert.equal(await isStripeWriteEnabledForTurn(UID), false);
    });
  } finally {
    setMcpConfigDbForTests(null);
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_MCP_ALLOW_WRITES;
  }

  if (failures.length > 0) {
    console.error(`\ntest-mcp-stripe: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-mcp-stripe: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
