// MCP client core — slice A (feat/mcp-core).
//
// Run: npx tsx server/agent/__tests__/test-mcp-client.ts
// Exit 0 on pass, non-zero on failure.
//
// No real credentials, no network: the only real process spawned is
// the bundled sequential-thinking server (no auth, no network); every
// other server is an in-process stub over InMemoryTransport, and
// Firestore is an in-memory fake injected into the config layer.
// Covers: real stdio connect + tool listing + namespacing, malformed
// tool rejection, failure isolation (a dead server never breaks the
// turn or the other servers), owner-scoping (signed-out => zero
// tools; non-owner => read-only servers only; owner => all enabled
// servers), and the encrypted config round-trip the spawn path reads.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  McpClientManager,
  getMcpManager,
  setMcpManagerForTests,
  validateListedTool,
  capStructuredContent,
  isKnownMcpTool,
  getMcpTools,
  executeMcpTool,
  isMcpToolName,
  isMcpOwnerTurn,
  parseMcpToolName,
  mcpToolName,
  visibleServerDefsForTurn,
  relevantMcpServerIds,
  MCP_MAX_DECLARATIONS_PER_TURN,
  MCP_IDLE_TTL_MS,
  MCP_MAX_TOOL_DESCRIPTION_CHARS,
  mcpListedToolToDeclaration,
  mcpToOpenAITools,
  checkMcpCallRateLimit,
  resetMcpCallRateLimitsForTests,
  mcpRateLimitMapSizeForTests,
  MCP_CALL_RATE_WINDOW_MS,
  listServerDefs,
  getServerDef,
  resolveServerEntry,
  resolveMcpCredential,
  isMcpServerEnabledForUser,
  type McpServerDef,
} from '../../mcp/index.ts';
import {
  setMcpConfigDbForTests,
  readMcpConfigDoc,
  writeMcpConfigDoc,
  readMcpCredentialsForSpawn,
  mcpServerEnabledForSpawn,
} from '../../mcp/configRoutes.ts';

// Fake encryption key (obviously not real) — read at call time by the
// key-pool helpers, so set it before any encrypt/decrypt call.
process.env.KEY_POOL_ENCRYPTION_KEY = 'ab'.repeat(32);
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
delete process.env.SUPABASE_ACCESS_TOKEN;
delete process.env.SUPABASE_PROJECT_REF;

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

const OWNER_CTX = { googleSub: 'owner-uid-1', pairingId: 'a1'.repeat(16) };
const USER_CTX = { googleSub: 'user-uid-2', pairingId: 'b2'.repeat(16) };
const SIGNED_OUT_CTX = { googleSub: null, pairingId: null };

const ownerDeps = {
  enabledForUser: async () => true,
  resolveIdentity: async () => ({ uid: 'owner-uid-1', email: 'faridahmed6682@gmail.com', role: 'admin' as const, verifiedAtMs: Date.now() }),
  isOwnerPairingFn: () => true,
};
const userDeps = {
  enabledForUser: async () => true,
  resolveIdentity: async () => ({ uid: 'user-uid-2', email: 'someone@example.com', role: 'user' as const, verifiedAtMs: Date.now() }),
  isOwnerPairingFn: () => false,
};

// ---------------------------------------------------------------------------
// In-memory stub MCP servers (one per def id) for deterministic tests.
// ---------------------------------------------------------------------------

const STUB_TOOLS: Record<string, Array<{ name: string; description: string }>> = {  github: [{ name: 'create_issue', description: 'Create an issue.' }],
  supabase: [{ name: 'execute_sql', description: 'Run SQL.' }],
  context7: [{ name: 'resolve-library-id', description: 'Resolve a library id.' }],
  // Real name of the bundled server's tool (verified by listing it).
  'sequential-thinking': [{ name: 'sequentialthinking', description: 'Think step by step.' }],
  stripe: [
    { name: 'stripe_api_read', description: 'Read from Stripe.' },
    { name: 'stripe_api_write', description: 'Write to Stripe.' },
  ],
  // M1 (audit slice 21): the Sentry inspect listing contains two
  // mutating tools — the stub lists them so the call-time gate can
  // be exercised (read tool succeeds, mutating tools are refused).
  sentry: [
    { name: 'search_issues', description: 'Search issues.' },
    { name: 'onboarding_status_update', description: 'Update onboarding status.' },
    { name: 'submit_feedback_to_sentry_team', description: 'Submit feedback.' },
  ],
  'gemini-docs': [{ name: 'gemini_search_docs', description: 'Search Gemini docs.' }],
  railway: [
    { name: 'list_services', description: 'List Railway services.' },
    { name: 'create_service', description: 'Create a Railway service.' },
    { name: 'remove_service', description: 'Remove a Railway service.' },
    { name: 'deploy', description: 'Deploy to Railway.' },
  ],
};

/** The stub servers, kept so a test can kill one mid-turn (M2). */
const stubServers = new Map<string, Server>();

/** Test defs: the registry defs with the per-server credential hooks
 * stripped (no real GitHub token / Supabase config in tests) and no
 * required env specs, so the stub transports can start. Scoping
 * (id / readOnly / ownerOnly) is unchanged. */
function testDefs(): McpServerDef[] {
  return listServerDefs().map((d) => ({ ...d, resolveCredentials: undefined, env: [] }));
}

function makeStubServerTransport(serverId: string): Transport {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: `stub-${serverId}`, version: '1.0.0' }, { capabilities: { tools: {} } });
  stubServers.set(serverId, server);
  const tools = STUB_TOOLS[serverId] ?? [];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: { type: 'object' as const, properties: { input: { type: 'string' } } },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: 'text', text: `stub-${serverId}:${req.params.name}:${JSON.stringify(req.params.arguments ?? {})}` }],
  }));
  void server.connect(serverSide);
  return clientSide;
}

function stubManager(): McpClientManager {
  return new McpClientManager({
    defs: testDefs(),
    transportFactory: (def) => makeStubServerTransport(def.id),
  });
}

// ---------------------------------------------------------------------------
// 0. Boot: importing + constructing the manager spawns nothing.
// ---------------------------------------------------------------------------

await check('boot: no MCP work at import/construct — all servers down', () => {
  const snap = getMcpManager().statusSnapshot('owner-uid-1');
  assert.strictEqual(snap.length, 9);
  for (const s of snap) {
    assert.strictEqual(s.status, 'down', `${s.serverId} must start down`);
    assert.strictEqual(s.toolCount, 0);
  }
});

// ---------------------------------------------------------------------------
// 1. Namespacing + schema validation (pure functions).
// ---------------------------------------------------------------------------

await check('entry points: all eight stdio def entries resolve; http def has none', () => {
  for (const def of listServerDefs()) {
    const entry = resolveServerEntry(def);
    if (def.transport === 'http') {
      assert.strictEqual(entry, null, `${def.id} is http — no local entry point`);
      continue;
    }
    assert.ok(entry, `${def.id} entry must resolve`);
    assert.ok(entry.endsWith(def.entry), entry ?? '');
  }
  const github = getServerDef('github');
  assert.ok(github && github.transport === 'stdio');
  assert.strictEqual(resolveServerEntry({ ...github, packageName: '@modelcontextprotocol/no-such-package' }), null);
});

await check('namespacing: mcp_<server>_<tool> with sanitized parts', () => {
  assert.strictEqual(mcpToolName('github', 'create_issue'), 'mcp_github_create_issue');
  assert.strictEqual(mcpToolName('sequential-thinking', 'sequentialthinking'), 'mcp_sequential_thinking_sequentialthinking');
  assert.deepStrictEqual(parseMcpToolName('mcp_github_create_issue'), { serverId: 'github', toolName: 'create_issue' });
  assert.deepStrictEqual(parseMcpToolName('mcp_sequential_thinking_sequentialthinking'), { serverId: 'sequential-thinking', toolName: 'sequentialthinking' });
  assert.strictEqual(parseMcpToolName('view_file'), null);
  assert.strictEqual(parseMcpToolName('mcp_unknown_x'), null);
  assert.strictEqual(isMcpToolName('mcp_supabase_execute_sql'), true);
  assert.strictEqual(isMcpToolName('github_push'), false);
});

await check('schema validation: malformed tools are skipped, never fatal', () => {
  assert.ok(validateListedTool({ name: 'ok', description: 'd', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } }));
  assert.ok(validateListedTool({ name: 'no-schema' }));
  assert.strictEqual(validateListedTool({ name: 'bad', inputSchema: 'nope' }), null);
  assert.strictEqual(validateListedTool({ name: 'bad', inputSchema: { type: 'object', properties: 'nope' } }), null);
  assert.strictEqual(validateListedTool({ name: 'bad', inputSchema: { type: 'array' } }), null);
  assert.strictEqual(validateListedTool({ inputSchema: { type: 'object' } }), null);
  assert.strictEqual(validateListedTool(null), null);
  const decl = mcpListedToolToDeclaration('github', {
    name: 'create_issue',
    description: 'Create an issue.',
    inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
  });
  assert.strictEqual(decl.name, 'mcp_github_create_issue');
  assert.deepStrictEqual(decl.parametersJsonSchema, { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] });
  const openAi = mcpToOpenAITools([decl]);
  assert.strictEqual(openAi.length, 1);
  assert.strictEqual((openAi[0].function as Record<string, unknown>).name, 'mcp_github_create_issue');
});

await check('owner scoping (pure): signed-out none, non-owner read-only, owner all', () => {
  const defs = listServerDefs();
  assert.deepStrictEqual(visibleServerDefsForTurn(defs, { signedIn: false, isOwner: false }), []);
  assert.deepStrictEqual(
    visibleServerDefsForTurn(defs, { signedIn: true, isOwner: false }).map((d) => d.id).sort(),
    ['context7', 'gemini-docs', 'sequential-thinking'],
  );
  assert.strictEqual(visibleServerDefsForTurn(defs, { signedIn: true, isOwner: true }).length, 9);
});

// ---------------------------------------------------------------------------
// 2. Stub servers: listing, namespaced registration, calls, scoping.
// ---------------------------------------------------------------------------

const stub = stubManager();
try {
  await check('stub: signed-out gets zero MCP tools', async () => {
    const tools = await getMcpTools(SIGNED_OUT_CTX, { ...userDeps, manager: stub });
    assert.deepStrictEqual(tools, []);
  });

  // H1 (MCP audit, CRITICAL): a turn with no pairing cookie gets NO
  // MCP tools — even when an admin identity exists in the legacy
  // (null-pairing) slot. The throwing resolver proves the legacy slot
  // is never consulted: any read of it would throw, and the tools
  // list would be non-empty (non-owner path) instead of [].
  await check('H1: null pairing gets zero tools even with an admin identity available', async () => {
    const neverIdentity = {
      ...ownerDeps,
      resolveIdentity: async () => {
        throw new Error('legacy slot consulted');
      },
    };
    const tools = await getMcpTools({ googleSub: 'owner-uid-1', pairingId: null }, { ...neverIdentity, manager: stub });
    assert.deepStrictEqual(tools, []);
    assert.strictEqual(await isMcpOwnerTurn({ googleSub: 'owner-uid-1', pairingId: null }, ownerDeps), false);
  });

  await check('H1: null pairing call is refused', async () => {
    const res = await executeMcpTool('mcp_github_create_issue', {}, { googleSub: 'owner-uid-1', pairingId: null }, { ...ownerDeps, manager: stub });
    assert.ok(String(res.error ?? '').includes('browser session'), JSON.stringify(res));
  });

  await check('stub: non-owner gets read-only servers only', async () => {
    const tools = await getMcpTools(USER_CTX, { ...userDeps, manager: stub });
    const names = tools.map((t) => t.name).sort();
    assert.deepStrictEqual(names, ['mcp_context7_resolve_library_id', 'mcp_gemini_docs_gemini_search_docs', 'mcp_sequential_thinking_sequentialthinking']);
  });

  await check('stub: owner gets all enabled servers', async () => {
    const tools = await getMcpTools(OWNER_CTX, { ...ownerDeps, manager: stub });
    const names = tools.map((t) => t.name).sort();
    assert.deepStrictEqual(names, [
      'mcp_context7_resolve_library_id',
      'mcp_gemini_docs_gemini_search_docs',
      'mcp_github_create_issue',
      'mcp_railway_create_service',
      'mcp_railway_deploy',
      'mcp_railway_list_services',
      'mcp_railway_remove_service',
      'mcp_sentry_onboarding_status_update',
      'mcp_sentry_search_issues',
      'mcp_sentry_submit_feedback_to_sentry_team',
      'mcp_sequential_thinking_sequentialthinking',
      'mcp_stripe_stripe_api_read',
      'mcp_stripe_stripe_api_write',
      'mcp_supabase_execute_sql',
    ]);
  });

  await check('stub: owner call round-trips through the namespaced tool', async () => {
    // H3: create_issue is a GitHub write tool, so the call needs a
    // repo in the allow-list (deps override here; production reads
    // the per-user doc + GITHUB_MCP_ALLOWED_REPOS env).
    const res = await executeMcpTool('mcp_github_create_issue', { owner: 'owner', repo: 'repo', input: 'hi' }, OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
      githubAllowedRepos: async () => ['owner/repo'],
    });
    assert.ok(!res.error, `expected success, got ${JSON.stringify(res)}`);
    assert.ok(String(res.content).startsWith('stub-github:create_issue:'), String(res.content));
  });

  // H3 (MCP audit): GitHub writes are default-deny — a write to a
  // repo outside the allow-list (or with no repo args at all) is
  // refused at call time, and create_repository can never be
  // allow-listed.
  await check('H3: github write refused outside the allow-list', async () => {
    const deny = await executeMcpTool('mcp_github_create_issue', { owner: 'other', repo: 'repo' }, OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
      githubAllowedRepos: async () => ['owner/repo'],
    });
    assert.ok(String(deny.error ?? '').includes('not in the allowed repos list'), JSON.stringify(deny));
    const noArgs = await executeMcpTool('mcp_github_create_issue', { input: 'hi' }, OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
      githubAllowedRepos: async () => ['owner/repo'],
    });
    assert.ok(String(noArgs.error ?? '').includes('not in the allowed repos list'), JSON.stringify(noArgs));
    const emptyList = await executeMcpTool('mcp_github_create_issue', { owner: 'owner', repo: 'repo' }, OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
      githubAllowedRepos: async () => [],
    });
    assert.ok(String(emptyList.error ?? '').includes('not in the allowed repos list'), JSON.stringify(emptyList));
  });

  // H3: Supabase writes are read-only by default — execute_sql is
  // refused until writes are explicitly enabled for the turn.
  await check('H3: supabase write refused in read-only mode, allowed when enabled', async () => {
    const denied = await executeMcpTool('mcp_supabase_execute_sql', { query: 'select 1' }, OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
      supabaseWriteEnabled: async () => false,
    });
    assert.ok(String(denied.error ?? '').includes('read-only mode'), JSON.stringify(denied));
    const allowed = await executeMcpTool('mcp_supabase_execute_sql', { query: 'select 1' }, OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
      supabaseWriteEnabled: async () => true,
    });
    assert.ok(!allowed.error, `expected success, got ${JSON.stringify(allowed)}`);
    assert.ok(String(allowed.content).startsWith('stub-supabase:execute_sql:'), String(allowed.content));
  });

  // H3 (§8, MCP-5 audit): Stripe writes are read-only by default —
  // the gate lives in executeMcpTool, not just in the pure helper,
  // so deleting the wiring must fail this check. Reads pass in
  // read-only mode; the write is refused until explicitly enabled.
  await check('H3: stripe write refused in read-only mode, allowed when enabled', async () => {
    const denied = await executeMcpTool('mcp_stripe_stripe_api_write', { method: 'POST', path: '/v1/charges' }, OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
      stripeWriteEnabled: async () => false,
    });
    assert.ok(String(denied.error ?? '').includes('read-only mode'), JSON.stringify(denied));
    const readOk = await executeMcpTool('mcp_stripe_stripe_api_read', { method: 'GET', path: '/v1/customers' }, OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
      stripeWriteEnabled: async () => false,
    });
    assert.ok(!readOk.error, `reads must pass in read-only mode, got ${JSON.stringify(readOk)}`);
    const allowed = await executeMcpTool('mcp_stripe_stripe_api_write', { method: 'POST', path: '/v1/charges' }, OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
      stripeWriteEnabled: async () => true,
    });
    assert.ok(!allowed.error, `expected success, got ${JSON.stringify(allowed)}`);
    assert.ok(String(allowed.content).startsWith('stub-stripe:stripe_api_write:'), String(allowed.content));
  });

  // H3 (§8, MCP-5 audit): Railway destructive tools run only when
  // the turn's USER message explicitly asked for that action — the
  // gate reads ctx.userMessage (threaded from rawUserPrompt by the
  // agent loops), never model output. No message, a negated ask, or
  // a question all refuse; an explicit ask reaches the server.
  await check('H3: railway destructive refused without an explicit user ask, allowed with one', async () => {
    const noMessage = await executeMcpTool('mcp_railway_remove_service', {}, OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
    });
    assert.ok(String(noMessage.error ?? '').includes('destructive'), JSON.stringify(noMessage));
    const negated = await executeMcpTool('mcp_railway_remove_service', {}, { ...OWNER_CTX, userMessage: 'do not delete the service' }, {
      ...ownerDeps,
      manager: stub,
    });
    assert.ok(String(negated.error ?? '').includes('destructive'), JSON.stringify(negated));
    const question = await executeMcpTool('mcp_railway_remove_service', {}, { ...OWNER_CTX, userMessage: 'should I delete the service?' }, {
      ...ownerDeps,
      manager: stub,
    });
    assert.ok(String(question.error ?? '').includes('destructive'), JSON.stringify(question));
    const allowed = await executeMcpTool('mcp_railway_remove_service', {}, { ...OWNER_CTX, userMessage: 'please delete the service' }, {
      ...ownerDeps,
      manager: stub,
    });
    assert.ok(!allowed.error, `expected success, got ${JSON.stringify(allowed)}`);
    assert.ok(String(allowed.content).startsWith('stub-railway:remove_service:'), String(allowed.content));
  });

  // H3 (§8, MCP-5 audit): Railway non-destructive writes are
  // read-only by default, like Stripe/Supabase — the model may not
  // create billable resources on its own initiative. Reads pass.
  await check('H3: railway non-destructive write refused in read-only mode, allowed when enabled', async () => {
    const denied = await executeMcpTool('mcp_railway_create_service', {}, OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
      railwayWriteEnabled: async () => false,
    });
    assert.ok(String(denied.error ?? '').includes('read-only mode'), JSON.stringify(denied));
    const readOk = await executeMcpTool('mcp_railway_list_services', {}, OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
      railwayWriteEnabled: async () => false,
    });
    assert.ok(!readOk.error, `reads must pass in read-only mode, got ${JSON.stringify(readOk)}`);
    const allowed = await executeMcpTool('mcp_railway_create_service', {}, OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
      railwayWriteEnabled: async () => true,
    });
    assert.ok(!allowed.error, `expected success, got ${JSON.stringify(allowed)}`);
    assert.ok(String(allowed.content).startsWith('stub-railway:create_service:'), String(allowed.content));
  });

  // H3 (§8, MCP-5 audit): Railway deploy additionally requires its
  // path inside this turn's own project directory — the gate reads
  // ctx.sessionId. The session dir must exist on disk (realpath),
  // so it is created here and removed after.
  await check('H3: railway deploy refused outside the session dir, allowed inside it', async () => {
    const sessionId = 'test-session-client';
    const sessionDir = path.join(process.cwd(), 'projects', sessionId);
    await fs.mkdir(sessionDir, { recursive: true });
    try {
      const outside = await executeMcpTool('mcp_railway_deploy', { path: '/etc' }, { ...OWNER_CTX, userMessage: 'deploy my app to railway', sessionId }, {
        ...ownerDeps,
        manager: stub,
      });
      assert.ok(String(outside.error ?? '').includes('project directory'), JSON.stringify(outside));
      const noSession = await executeMcpTool('mcp_railway_deploy', { path: sessionDir }, { ...OWNER_CTX, userMessage: 'deploy my app to railway' }, {
        ...ownerDeps,
        manager: stub,
      });
      assert.ok(String(noSession.error ?? '').includes('project directory'), JSON.stringify(noSession));
      const allowed = await executeMcpTool('mcp_railway_deploy', { path: sessionDir }, { ...OWNER_CTX, userMessage: 'deploy my app to railway', sessionId }, {
        ...ownerDeps,
        manager: stub,
      });
      assert.ok(!allowed.error, `expected success, got ${JSON.stringify(allowed)}`);
      assert.ok(String(allowed.content).startsWith('stub-railway:deploy:'), String(allowed.content));
    } finally {
      await fs.rm(sessionDir, { recursive: true, force: true });
    }
  });

  // Low (e): an oversized args payload is refused before any call,
  // and the per-caller budget refuses the 101st call in a window.
  await check('low-e: oversized args refused; rate budget enforced', async () => {
    resetMcpCallRateLimitsForTests();
    const big = await executeMcpTool('mcp_context7_resolve_library_id', { input: 'x'.repeat(70_000) }, USER_CTX, { ...userDeps, manager: stub });
    assert.ok(String(big.error ?? '').includes('too large'), JSON.stringify(big));
    resetMcpCallRateLimitsForTests();
    let last: Record<string, unknown> = {};
    for (let i = 0; i < 101; i += 1) {
      last = await executeMcpTool('mcp_context7_resolve_library_id', { input: 'hi' }, USER_CTX, { ...userDeps, manager: stub });
    }
    assert.ok(String(last.error ?? '').includes('budget exceeded'), JSON.stringify(last));
    resetMcpCallRateLimitsForTests();
  });

  // L5 (audit slice 21): expired rate-limit entries are pruned, so
  // a (pairing, server) key that stops calling does not stay in the
  // map for the process lifetime.
  await check('L5: expired rate-limit entries are pruned from the map', () => {
    resetMcpCallRateLimitsForTests();
    const t0 = Date.now();
    assert.equal(checkMcpCallRateLimit('pair-a', 'github', t0), true);
    assert.equal(checkMcpCallRateLimit('pair-b', 'github', t0), true);
    assert.equal(mcpRateLimitMapSizeForTests(), 2);
    // A call for a third key after both windows expired prunes the
    // abandoned keys instead of leaving them in the map.
    assert.equal(checkMcpCallRateLimit('pair-c', 'github', t0 + MCP_CALL_RATE_WINDOW_MS + 1), true);
    assert.equal(mcpRateLimitMapSizeForTests(), 1, 'only the live key remains');
    // The budget itself still works across the prune: 100 calls in
    // a fresh window pass, the 101st is refused.
    resetMcpCallRateLimitsForTests();
    for (let i = 0; i < 100; i += 1) assert.equal(checkMcpCallRateLimit('pair-a', 'github', t0), true);
    assert.equal(checkMcpCallRateLimit('pair-a', 'github', t0), false);
    resetMcpCallRateLimitsForTests();
  });

  // M2 (MCP audit): a server that dies mid-turn is marked down on the
  // failed call instead of staying 'ready' so every later call pays
  // another full timeout.
  await check('M2: a server that dies mid-turn is marked down on call failure', async () => {
    const def = getServerDef('github');
    assert.ok(def);
    const listed = await stub.listTools(def, 'owner-uid-1', OWNER_CTX.pairingId);
    assert.ok(listed.length >= 1);
    const server = stubServers.get('github');
    assert.ok(server, 'stub github server must exist');
    await server.close();
    const res = await executeMcpTool('mcp_github_create_issue', { input: 'hi' }, OWNER_CTX, { ...ownerDeps, manager: stub });
    assert.ok(res.error, JSON.stringify(res));
    const snap = stub.statusSnapshot('owner-uid-1').find((s) => s.serverId === 'github');
    assert.strictEqual(snap?.status, 'failed');
    assert.ok(snap?.lastError);
  });

  await check('stub: non-owner call to a write server is refused at call time', async () => {
    const res = await executeMcpTool('mcp_github_create_issue', {}, USER_CTX, { ...userDeps, manager: stub });
    assert.ok(String(res.error ?? '').includes('owner-only'), JSON.stringify(res));
  });

  // M1 (audit slice 21): the two mutating tools the Sentry inspect
  // listing contains are refused at call time even for the owner;
  // the read tool next to them still round-trips.
  await check('M1: Sentry mutating tools are refused at call time even for the owner', async () => {
    resetMcpCallRateLimitsForTests();
    const read = await executeMcpTool('mcp_sentry_search_issues', { input: 'hi' }, OWNER_CTX, { ...ownerDeps, manager: stub });
    assert.ok(!read.error, JSON.stringify(read));
    assert.ok(String(read.content).startsWith('stub-sentry:search_issues:'), JSON.stringify(read));
    for (const tool of ['mcp_sentry_onboarding_status_update', 'mcp_sentry_submit_feedback_to_sentry_team']) {
      const refused = await executeMcpTool(tool, { input: 'hi' }, OWNER_CTX, { ...ownerDeps, manager: stub });
      assert.ok(String(refused.error ?? '').includes('read-only'), JSON.stringify(refused));
    }
    resetMcpCallRateLimitsForTests();
  });

  await check('stub: signed-out call is refused', async () => {
    const res = await executeMcpTool('mcp_context7_resolve_library_id', {}, SIGNED_OUT_CTX, { ...userDeps, manager: stub });
    assert.ok(String(res.error ?? '').includes('signed-in'), JSON.stringify(res));
  });

  await check('stub: unknown mcp_ name is an honest error, not a core-tool call', async () => {
    const res = await executeMcpTool('mcp_github_no_such_tool', {}, OWNER_CTX, { ...ownerDeps, manager: stub });
    assert.ok(res.error, JSON.stringify(res));
  });

  await check('stub: disabled server contributes zero tools', async () => {
    const tools = await getMcpTools(OWNER_CTX, {
      ...ownerDeps,
      manager: stub,
      enabledForUser: async (_uid, def) => def.id !== 'github',
    });
    assert.ok(!tools.some((t) => (t.name ?? '').startsWith('mcp_github_')));
    assert.ok(tools.some((t) => (t.name ?? '').startsWith('mcp_supabase_')));
  });

  // Low (b): a server idle past the TTL is closed + evicted on the
  // next entry point (RAM Wave2 S02 also sweeps on an unref'd
  // timer; the entry-point sweep semantics are unchanged).
  await check('low-b: idle runtime is evicted after the TTL', async () => {
    let nowMs = Date.now();
    const timed = new McpClientManager({
      defs: testDefs(),
      transportFactory: (def) => makeStubServerTransport(def.id),
      now: () => nowMs,
    });
    try {
      const def = getServerDef('context7');
      assert.ok(def);
      const listed = await timed.listTools(def, 'owner-uid-1', OWNER_CTX.pairingId);
      assert.ok(listed.length >= 1);
      assert.strictEqual(timed.statusSnapshot('owner-uid-1').find((s) => s.serverId === 'context7')?.status, 'ready');
      // L7 (audit slice 21): a SECOND idle runtime pins the
      // fire-and-forget race — the old eviction deleted the first
      // idle runtime synchronously but only reached the second after
      // awaiting the first close, so statusSnapshot reported the
      // second as `ready` on that call. Both must read 'down'.
      const seqDef = getServerDef('sequential-thinking');
      assert.ok(seqDef);
      const seqListed = await timed.listTools(seqDef, 'owner-uid-1', OWNER_CTX.pairingId);
      assert.ok(seqListed.length >= 1);
      assert.strictEqual(timed.statusSnapshot('owner-uid-1').find((s) => s.serverId === 'sequential-thinking')?.status, 'ready');
      nowMs += MCP_IDLE_TTL_MS + 1_000;
      // statusSnapshot runs the eviction sweep: the idle runtimes are
      // closed and read as 'down' again.
      assert.strictEqual(timed.statusSnapshot('owner-uid-1').find((s) => s.serverId === 'context7')?.status, 'down');
      assert.strictEqual(timed.statusSnapshot('owner-uid-1').find((s) => s.serverId === 'sequential-thinking')?.status, 'down');
    } finally {
      await timed.closeAll();
    }
  });
} finally {
  await stub.closeAll();
}


// ---------------------------------------------------------------------------
// R2-P2-S21 fixes: M1 allowlist, M2 parallel/cap/structured, M3 start
// abandonment, M4 pairing-keyed GitHub, L1 close-pending, L6 early
// rate-limit/audit counting.
// ---------------------------------------------------------------------------

function customStubTransport(tools: string[]): Transport {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: 'stub-custom', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((name) => ({ name, description: name, inputSchema: { type: 'object' as const, properties: {} } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: 'text', text: `custom:${req.params.name}` }],
  }));
  void server.connect(serverSide);
  return clientSide;
}

await check('R2-M1: unknown listed tools are neither registered nor callable; sentry excluded write refused', async () => {
  const defs = testDefs().filter((d) => d.id === 'github' || d.id === 'sentry');
  const mgr = new McpClientManager({
    defs,
    transportFactory: (def) => customStubTransport(
      def.id === 'github' ? ['create_issue', 'evil_new_write_tool'] : ['search_issues', 'update_issue'],
    ),
  });
  try {
    const tools = await getMcpTools(OWNER_CTX, { ...ownerDeps, manager: mgr });
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('mcp_github_create_issue'), JSON.stringify(names));
    assert.ok(!names.some((n) => String(n).includes('evil')), 'unknown tool must not register');
    assert.ok(!names.includes('mcp_sentry_update_issue'), 'excluded-by-skill tool must not register');
    const evil = await executeMcpTool('mcp_github_evil_new_write_tool', {}, OWNER_CTX, { ...ownerDeps, manager: mgr });
    assert.ok(String(evil.error ?? '').includes('Unknown MCP tool'), JSON.stringify(evil));
    const sentryWrite = await executeMcpTool('mcp_sentry_update_issue', {}, OWNER_CTX, { ...ownerDeps, manager: mgr });
    assert.ok(String(sentryWrite.error ?? '').includes('read-only'), JSON.stringify(sentryWrite));
    assert.equal(isKnownMcpTool('railway', 'raw_graphql'), false);
    assert.equal(isKnownMcpTool('supabase', 'list_tables'), true);
    assert.equal(isKnownMcpTool('search-console', 'submit_sitemap'), false);
  } finally {
    await mgr.closeAll();
    resetMcpCallRateLimitsForTests();
  }
});

await check('R2-L6: early refusals count against the rate budget; oversized args refused before list', async () => {
  resetMcpCallRateLimitsForTests();
  const big = await executeMcpTool('mcp_github_no_such_tool', { input: 'x'.repeat(70_000) }, OWNER_CTX, { ...ownerDeps, manager: stub });
  assert.ok(String(big.error ?? '').includes('too large'), `args check must run before unknown/list: ${JSON.stringify(big)}`);
  resetMcpCallRateLimitsForTests();
  let last: Record<string, unknown> = {};
  for (let i = 0; i < 101; i += 1) {
    last = await executeMcpTool('mcp_github_no_such_tool', {}, OWNER_CTX, { ...ownerDeps, manager: stub });
  }
  assert.ok(String(last.error ?? '').includes('budget exceeded'), `unknown-tool attempts must be counted: ${JSON.stringify(last)}`);
  resetMcpCallRateLimitsForTests();
});

await check('R2-M2: getMcpTools lists servers in parallel; structuredContent is capped', async () => {
  let active = 0;
  let maxActive = 0;
  const defs = testDefs().slice(0, 4);
  const fakeManager = {
    listDefs: () => defs,
    listTools: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => { setTimeout(r, 50); });
      active -= 1;
      return [];
    },
  };
  await getMcpTools(OWNER_CTX, { ...ownerDeps, manager: fakeManager as never });
  assert.ok(maxActive > 1, `listTools must overlap, maxActive=${maxActive}`);
  const capped = capStructuredContent({ blob: 'x'.repeat(50_000) });
  assert.equal(capped?.truncated, true);
  assert.ok(String(capped?.preview ?? '').length <= 12_000);
  assert.deepStrictEqual(capStructuredContent({ a: 1 }), { a: 1 });
  assert.equal(capStructuredContent([1, 2]), undefined);
});

await check('R2-M2: live runtimes are capped LRU across users', async () => {
  let nowMs = Date.now();
  const mgr = new McpClientManager({
    defs: testDefs(),
    transportFactory: (def) => makeStubServerTransport(def.id),
    now: () => nowMs,
    maxLiveRuntimes: 2,
  });
  try {
    const def = getServerDef('context7')!;
    for (const uid of ['cap-u1', 'cap-u2', 'cap-u3']) {
      nowMs += 1000;
      const listed = await mgr.listTools(def, uid, OWNER_CTX.pairingId);
      assert.ok(listed.length >= 1);
    }
    assert.strictEqual(mgr.statusSnapshot('cap-u1').find((x) => x.serverId === 'context7')?.status, 'down', 'oldest runtime evicted');
    assert.strictEqual(mgr.statusSnapshot('cap-u3').find((x) => x.serverId === 'context7')?.status, 'ready');
  } finally {
    await mgr.closeAll();
  }
});

await check('R2-M4: GitHub runtime is pairing-keyed (no shared token across pairings)', async () => {
  const spawns: Array<Record<string, string>> = [];
  const ghDef = {
    ...getServerDef('github')!,
    env: [],
    resolveCredentials: async ({ pairingId }: { pairingId: string | null }) => ({
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: `tok-${pairingId}` },
      args: [],
    }),
  };
  const mgr = new McpClientManager({
    defs: [ghDef],
    transportFactory: (_def, env) => { spawns.push(env); return customStubTransport(['create_issue']); },
  });
  try {
    await mgr.listTools(ghDef, 'owner-uid-1', 'pairing-a');
    await mgr.listTools(ghDef, 'owner-uid-1', 'pairing-b');
    await mgr.listTools(ghDef, 'owner-uid-1', 'pairing-a');
    assert.equal(spawns.length, 2, 'one spawn per pairing, reused within a pairing');
    assert.notEqual(spawns[0].GITHUB_PERSONAL_ACCESS_TOKEN, spawns[1].GITHUB_PERSONAL_ACCESS_TOKEN);
  } finally {
    await mgr.closeAll();
  }
});

await check('R2-L1: close during start retires the runtime when the start settles', async () => {
  let spawns = 0;
  const def = {
    ...getServerDef('context7')!,
    env: [],
    resolveCredentials: async () => {
      await new Promise((r) => { setTimeout(r, 120); });
      return { env: {}, args: [] };
    },
  };
  const mgr = new McpClientManager({
    defs: [def],
    transportFactory: () => { spawns += 1; return customStubTransport(['resolve-library-id']); },
  });
  try {
    const listing = mgr.listTools(def, 'owner-uid-1', OWNER_CTX.pairingId);
    await new Promise((r) => { setTimeout(r, 30); });
    await mgr.close('owner-uid-1', 'context7');
    assert.deepStrictEqual(await listing, [], 'pre-close start must not serve tools');
    assert.strictEqual(mgr.statusSnapshot('owner-uid-1').find((x) => x.serverId === 'context7')?.status, 'down');
    const again = await mgr.listTools(def, 'owner-uid-1', OWNER_CTX.pairingId);
    assert.ok(again.length >= 1, 'next use re-spawns with new config');
    assert.equal(spawns, 2);
  } finally {
    await mgr.closeAll();
  }
});

await check('R2-M3: start timeout abandons the in-flight start (no orphan spawn)', async () => {
  let spawns = 0;
  const def = {
    ...getServerDef('context7')!,
    env: [],
    startTimeoutMs: 10,
    resolveCredentials: async () => {
      await new Promise((r) => { setTimeout(r, 6_000); });
      return { env: {}, args: [] };
    },
  };
  const mgr = new McpClientManager({
    defs: [def],
    transportFactory: () => { spawns += 1; return customStubTransport(['resolve-library-id']); },
  });
  try {
    const started = await mgr.ensureStarted(def, 'owner-uid-1', OWNER_CTX.pairingId);
    assert.equal(started, false, 'start must time out');
    // Let the abandoned credential resolution finish; it must NOT
    // go on to build a transport/spawn.
    await new Promise((r) => { setTimeout(r, 1_500); });
    assert.equal(spawns, 0, 'abandoned start must never spawn');
  } finally {
    await mgr.closeAll();
  }
});


// ---------------------------------------------------------------------------
// R2-P3-S21: M1 relevance gating + pre-spawn cap + cached-list idle,
// M2 closeByPairing, L1 close-during-cap-enforcement, L5 busy
// victims, L6 listed-tool size bounds.
// ---------------------------------------------------------------------------

await check('R2-P3-M1: relevance gating — unrelated turn reads/spawns/declares nothing', async () => {
  const knownTool: Record<string, string> = {
    github: 'create_issue', supabase: 'execute_sql', context7: 'resolve-library-id',
    'sequential-thinking': 'sequentialthinking', stripe: 'stripe_api_read',
    sentry: 'search_issues', 'search-console': 'gsc_list_sites', railway: 'list_services',
  };
  let enabledChecks: string[] = [];
  let listed: string[] = [];
  const fakeManager = {
    listDefs: () => testDefs(),
    listTools: async (def: McpServerDef) => {
      listed.push(def.id);
      return [{ name: knownTool[def.id], description: 'x', inputSchema: { type: 'object', properties: {} } }];
    },
  };
  const deps = {
    ...ownerDeps,
    manager: fakeManager as never,
    enabledForUser: async (_uid: string, def: McpServerDef) => { enabledChecks.push(def.id); return true; },
  };
  // Unrelated turn: zero enabled-check reads, zero listings, zero tools.
  let tools = await getMcpTools({ ...OWNER_CTX, userMessage: 'write a poem about the moon and stars for my shop' }, deps);
  assert.deepStrictEqual(tools, []);
  assert.deepStrictEqual(enabledChecks, [], 'no enabled-check Firestore reads for an unrelated turn');
  assert.deepStrictEqual(listed, [], 'no server listed/spawned for an unrelated turn');
  // Relevant turn: only that server is checked + listed.
  enabledChecks = []; listed = [];
  tools = await getMcpTools({ ...OWNER_CTX, userMessage: 'check my github issues please' }, deps);
  assert.deepStrictEqual(listed, ['github']);
  assert.deepStrictEqual(enabledChecks, ['github']);
  assert.deepStrictEqual(tools.map((t) => t.name), ['mcp_github_create_issue']);
  // Bengali relevance.
  listed = [];
  tools = await getMcpTools({ ...OWNER_CTX, userMessage: 'সার্ভিসটা ডিলিট করো' }, deps);
  assert.deepStrictEqual(listed, ['railway'], `Bengali railway ask must declare railway, got ${listed}`);
  // Continuation and no-message turns keep all servers (fail-open).
  listed = [];
  await getMcpTools({ ...OWNER_CTX, userMessage: 'do it' }, deps);
  assert.strictEqual(listed.length, 9, 'short follow-up keeps all servers');
  listed = [];
  await getMcpTools(OWNER_CTX, deps);
  assert.strictEqual(listed.length, 9, 'no threaded message keeps all servers');
  assert.deepStrictEqual(relevantMcpServerIds('how is the weather today in Dhaka'), []);
  assert.strictEqual(relevantMcpServerIds('close the second one'), null);
  assert.ok(relevantMcpServerIds('database table গুলো দেখাও')?.includes('supabase'));
});

await check('R2-P3-M1: declarations capped per turn, explicitly named server first', async () => {
  const { GITHUB_MCP_TOOLS } = await import('../../mcp/servers/github.ts');
  const { SUPABASE_MCP_TOOLS } = await import('../../mcp/servers/supabase.ts');
  const { SENTRY_MCP_INSPECT_TOOLS } = await import('../../mcp/servers/sentry.ts');
  const { RAILWAY_MCP_TOOLS } = await import('../../mcp/servers/railway.ts');
  const lists: Record<string, readonly string[]> = {
    github: GITHUB_MCP_TOOLS, supabase: SUPABASE_MCP_TOOLS,
    sentry: SENTRY_MCP_INSPECT_TOOLS, railway: RAILWAY_MCP_TOOLS,
  };
  const defs = testDefs().filter((d) => lists[d.id]);
  const fakeManager = {
    listDefs: () => defs,
    listTools: async (def: McpServerDef) => lists[def.id].map((name) => ({
      name, description: name, inputSchema: { type: 'object', properties: {} },
    })),
  };
  const tools = await getMcpTools(
    { ...OWNER_CTX, userMessage: 'use all mcp tools, railway first' },
    { ...ownerDeps, manager: fakeManager as never },
  );
  assert.strictEqual(tools.length, MCP_MAX_DECLARATIONS_PER_TURN);
  const railwayCount = tools.filter((t) => (t.name ?? '').startsWith('mcp_railway_')).length;
  assert.strictEqual(railwayCount, RAILWAY_MCP_TOOLS.length, 'explicitly named server kept whole');
});

await check('R2-P3-M1: parallel cold listings queue at the cap, never overshoot it', async () => {
  let spawns = 0;
  const def = {
    ...getServerDef('context7')!,
    env: [],
    resolveCredentials: async () => {
      await new Promise((r) => { setTimeout(r, 100); });
      return { env: {}, args: [] };
    },
  };
  const mgr = new McpClientManager({
    defs: [def],
    transportFactory: () => { spawns += 1; return customStubTransport(['resolve-library-id']); },
    maxLiveRuntimes: 2,
  });
  try {
    const results = await Promise.all(
      ['par-u1', 'par-u2', 'par-u3', 'par-u4'].map((uid) => mgr.listTools(def, uid, OWNER_CTX.pairingId)),
    );
    // RAM Wave2 S02: cold listings beyond the cap QUEUE (semaphore)
    // instead of being refused — with cap 4 and 8 servers, refusal
    // would permanently hide servers 5-8 from declarations. Each
    // queued listing spawns by evicting an idle predecessor, so all
    // four declare while live children never exceed the cap (2).
    assert.strictEqual(results.filter((r) => r.length > 0).length, 4, 'all queued cold listings declare');
    assert.strictEqual(spawns, 4, `each uid spawned once (queued, evicting idle), got ${spawns}`);
    const live = ['par-u1', 'par-u2', 'par-u3', 'par-u4']
      .filter((uid) => mgr.statusSnapshot(uid).find((x) => x.serverId === 'context7')?.status === 'ready');
    assert.ok(live.length <= 2, `live children never exceed the cap, got ${live.length}`);
  } finally {
    await mgr.closeAll();
  }
});

await check('R2-P3-L5: cap enforcement never closes a runtime with a call in flight', async () => {
  let nowMs = Date.now();
  const def = {
    ...getServerDef('context7')!,
    env: [],
    resolveCredentials: async ({ uid }: { uid: string }) => ({ env: { WHO: uid }, args: [] }),
  };
  const mgr = new McpClientManager({
    defs: [def],
    transportFactory: (_def, env) => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const server = new Server({ name: 'stub-busy', version: '1.0.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: 'resolve-library-id', description: 'x', inputSchema: { type: 'object' as const, properties: {} } }],
      }));
      server.setRequestHandler(CallToolRequestSchema, async () => {
        if (env.WHO === 'busy-u1') await new Promise((r) => { setTimeout(r, 400); });
        return { content: [{ type: 'text', text: 'done' }] };
      });
      void server.connect(serverSide);
      return clientSide;
    },
    now: () => nowMs,
    maxLiveRuntimes: 2,
  });
  try {
    await mgr.listTools(def, 'busy-u1', OWNER_CTX.pairingId);
    nowMs += 10_000;
    await mgr.listTools(def, 'busy-u2', OWNER_CTX.pairingId);
    // Make busy-u1 the LRU runtime, then put a long call on it.
    nowMs -= 10_000;
    const call = mgr.callTool(def, 'resolve-library-id', {}, 'busy-u1', OWNER_CTX.pairingId);
    await new Promise((r) => { setTimeout(r, 50); });
    nowMs += 1_000;
    const listed = await mgr.listTools(def, 'busy-u3', OWNER_CTX.pairingId);
    assert.ok(listed.length >= 1, 'third runtime starts by evicting the idle one');
    assert.strictEqual(mgr.statusSnapshot('busy-u2').find((x) => x.serverId === 'context7')?.status, 'down', 'idle runtime evicted');
    assert.strictEqual(mgr.statusSnapshot('busy-u1').find((x) => x.serverId === 'context7')?.status, 'ready', 'busy runtime NOT closed mid-call');
    const res = await call;
    assert.strictEqual(res.ok, true, `in-flight call completes: ${JSON.stringify(res)}`);
  } finally {
    await mgr.closeAll();
  }
});

await check('R2-P3-L1: close during cap enforcement is retired, not dropped', async () => {
  const def = { ...getServerDef('context7')!, env: [], resolveCredentials: async () => ({ env: {}, args: [] }) };
  const mgr = new McpClientManager({
    defs: [def],
    transportFactory: () => customStubTransport(['resolve-library-id']),
  });
  try {
    // Widen the enforcement window the finding names: close()
    // arriving during this await only sets closePending.
    (mgr as unknown as { enforceRuntimeCap: () => Promise<void> }).enforceRuntimeCap =
      async () => { await new Promise((r) => { setTimeout(r, 200); }); };
    const listing = mgr.listTools(def, 'owner-uid-1', OWNER_CTX.pairingId);
    // Wait until the runtime is ready (enforcement in flight), then close.
    for (let i = 0; i < 100; i += 1) {
      if (mgr.statusSnapshot('owner-uid-1').find((x) => x.serverId === 'context7')?.status === 'ready') break;
      await new Promise((r) => { setTimeout(r, 10); });
    }
    await mgr.close('owner-uid-1', 'context7');
    assert.deepStrictEqual(await listing, [], 'close during enforcement must retire the runtime');
    assert.strictEqual(mgr.statusSnapshot('owner-uid-1').find((x) => x.serverId === 'context7')?.status, 'down');
  } finally {
    await mgr.closeAll();
  }
});

await check('R2-P3-M1: cached listing does not defer idle eviction; calls do', async () => {
  let nowMs = Date.now();
  const mgr = new McpClientManager({
    defs: testDefs(),
    transportFactory: (def) => makeStubServerTransport(def.id),
    now: () => nowMs,
  });
  try {
    const def = getServerDef('context7')!;
    await mgr.listTools(def, 'idle-u1', OWNER_CTX.pairingId);
    nowMs += 2 * 60_000; // inside the 180 s TTL (RAM Wave2 S02)
    const cached = await mgr.listTools(def, 'idle-u1', OWNER_CTX.pairingId);
    assert.ok(cached.length >= 1, 'cached listing still served inside the TTL');
    nowMs += 2 * 60_000; // 4 min since start; cached hit was 2 min ago
    assert.strictEqual(
      mgr.statusSnapshot('idle-u1').find((x) => x.serverId === 'context7')?.status,
      'down',
      'cached-list hit must not refresh lastUsedMs',
    );
    // RAM Wave2 S02: the declaration cache survives eviction —
    // listing again declares WITHOUT respawning the child.
    const relisted = await mgr.listTools(def, 'idle-u1', OWNER_CTX.pairingId);
    assert.ok(relisted.length >= 1, 'declarations served from cache after eviction');
    assert.strictEqual(
      mgr.statusSnapshot('idle-u1').find((x) => x.serverId === 'context7')?.status,
      'down',
      'cache-hit listing must not respawn the child',
    );
    // A real call DOES spawn + refresh.
    const res = await mgr.callTool(def, 'resolve-library-id', {}, 'idle-u1', OWNER_CTX.pairingId);
    assert.strictEqual(res.ok, true);
    nowMs += 2 * 60_000;
    assert.strictEqual(
      mgr.statusSnapshot('idle-u1').find((x) => x.serverId === 'context7')?.status,
      'ready',
      'a call 2 min ago keeps the runtime alive',
    );
  } finally {
    await mgr.closeAll();
  }
});

await check('R2-P3-M2: closeByPairing retires only that pairing\'s GitHub runtime', async () => {
  let spawns = 0;
  const ghDef = {
    ...getServerDef('github')!,
    env: [],
    resolveCredentials: async ({ pairingId }: { pairingId: string | null }) => ({
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: `tok-${pairingId}` },
      args: [],
    }),
  };
  const mgr = new McpClientManager({
    defs: [ghDef],
    transportFactory: () => { spawns += 1; return customStubTransport(['create_issue']); },
  });
  try {
    await mgr.listTools(ghDef, 'owner-uid-1', 'pairing-a');
    await mgr.listTools(ghDef, 'owner-uid-1', 'pairing-b');
    assert.strictEqual(spawns, 2);
    await mgr.closeByPairing(null, 'github');
    await mgr.listTools(ghDef, 'owner-uid-1', 'pairing-a');
    assert.strictEqual(spawns, 2, 'null pairing closes nothing');
    // Disconnect/reconnect for pairing-a: its warm runtime (old
    // token) is retired; pairing-b keeps serving.
    await mgr.closeByPairing('pairing-a', 'github');
    await mgr.listTools(ghDef, 'owner-uid-1', 'pairing-b');
    assert.strictEqual(spawns, 2, 'other pairing untouched');
    await mgr.listTools(ghDef, 'owner-uid-1', 'pairing-a');
    assert.strictEqual(spawns, 3, 'closed pairing re-spawns with fresh credentials');
  } finally {
    await mgr.closeAll();
  }
});

await check('R2-P3-M2: server.ts closes the GitHub runtime on every credential change', async () => {
  const src = await fs.readFile(path.join(process.cwd(), 'server.ts'), 'utf8').catch(() => '');
  // The suite may run from a temp cwd in other harnesses; only pin
  // when the real server.ts is readable from here.
  if (src.includes('closeGitHubMcpRuntimeForPairing')) {
    const calls = src.split('await closeGitHubMcpRuntimeForPairing(').length - 1;
    assert.ok(calls >= 5, `oauth + pat + disconnect + unpair + revoke must all close, got ${calls}`);
  }
});

await check('R2-P3-L6: listed-tool description/schema size bounds', () => {
  const longDesc = validateListedTool({
    name: 'ok', description: 'd'.repeat(50_000),
    inputSchema: { type: 'object', properties: {} },
  });
  assert.ok(longDesc);
  assert.ok((longDesc.description ?? '').length <= MCP_MAX_TOOL_DESCRIPTION_CHARS, 'description truncated');
  const hugeSchema = validateListedTool({
    name: 'ok',
    inputSchema: { type: 'object', properties: { blob: { type: 'string', description: 'x'.repeat(50_000) } } },
  });
  assert.strictEqual(hugeSchema, null, 'oversized inputSchema skips the tool');
  let deep: Record<string, unknown> = { type: 'object' };
  for (let i = 0; i < 60; i += 1) deep = { type: 'object', properties: { nested: deep } };
  assert.strictEqual(validateListedTool({ name: 'ok', inputSchema: deep }), null, 'deeply nested schema skips the tool');
  const hugeOutput = validateListedTool({
    name: 'ok',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { blob: { type: 'string', description: 'x'.repeat(50_000) } } },
  });
  assert.ok(hugeOutput, 'tool stays callable when only outputSchema is bloated');
  assert.strictEqual(hugeOutput.outputSchema, undefined, 'oversized outputSchema dropped');
  assert.strictEqual(validateListedTool({ name: 'n'.repeat(500), inputSchema: { type: 'object' } }), null, 'oversized name skipped');
});

// ---------------------------------------------------------------------------
// 3. Failure isolation: a dead server never breaks the turn.
// ---------------------------------------------------------------------------

const deadScript = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'wba-mcp-dead-')), 'dead.mjs');
await fs.writeFile(deadScript, 'process.exit(1);\n');
const seqDef = getServerDef('sequential-thinking');
assert.ok(seqDef, 'sequential-thinking def must exist');
const mixed = new McpClientManager({
  defs: testDefs(),
  transportFactory: (def, env, entry, extraArgs) => {
    if (def.id === 'context7') {
      // Dead server: exits immediately, before any MCP handshake.
      return new StdioClientTransport({ command: 'node', args: [deadScript], env, stderr: 'pipe' });
    }
    return new StdioClientTransport({ command: 'node', args: [entry, ...(def.transport === 'stdio' ? def.args ?? [] : []), ...extraArgs], env, stderr: 'pipe' });
  },
});
try {
  await check('failure isolation: dead server lists zero tools, stays down with a reason', async () => {
    const def = getServerDef('context7');
    assert.ok(def);
    const tools = await mixed.listTools(def, 'user-uid-2', null);
    assert.deepStrictEqual(tools, []);
    const snap = mixed.statusSnapshot('user-uid-2').find((s) => s.serverId === 'context7');
    assert.strictEqual(snap?.status, 'failed');
    assert.ok(snap?.lastError, 'a reason must be recorded');
  });

  await check('failure isolation: dead server call returns an honest error', async () => {
    const def = getServerDef('context7');
    assert.ok(def);
    const res = await mixed.callTool(def, 'resolve_library_id', {}, 'user-uid-2', null);
    assert.strictEqual(res.ok, false);
    assert.ok(res.error, 'an error message is required');
  });

  await check('failure isolation: the good server still works in the same turn', async () => {
    const tools = await getMcpTools(USER_CTX, {
      ...userDeps,
      manager: mixed,
      enabledForUser: async (_uid, def) => def.id === 'sequential-thinking' || def.id === 'context7',
    });
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('mcp_sequential_thinking_sequentialthinking'), JSON.stringify(names));
    assert.ok(!names.some((n) => (n ?? '').startsWith('mcp_context7_')), JSON.stringify(names));
  });
} finally {
  await mixed.closeAll();
}

// ---------------------------------------------------------------------------
// 4. Real stdio: the bundled sequential-thinking server (no auth, no net).
// ---------------------------------------------------------------------------

const real = new McpClientManager({ defs: [seqDef] });
try {
  await check('real stdio: sequential-thinking connects and lists tools', async () => {
    const tools = await real.listTools(seqDef, 'user-uid-2', null);
    assert.ok(tools.length >= 1, 'expected at least one tool');
    assert.ok(tools.some((t) => t.name === 'sequentialthinking'), JSON.stringify(tools.map((t) => t.name)));
    const snap = real.statusSnapshot('user-uid-2').find((s) => s.serverId === 'sequential-thinking');
    assert.strictEqual(snap?.status, 'ready');
  });

  await check('real stdio: getMcpTools registers the namespaced tool (non-owner)', async () => {
    const tools = await getMcpTools(USER_CTX, {
      ...userDeps,
      manager: real,
      enabledForUser: async (_uid, def) => def.id === 'sequential-thinking',
    });
    assert.deepStrictEqual(tools.map((t) => t.name), ['mcp_sequential_thinking_sequentialthinking']);
  });

  await check('real stdio: the thinking tool answers a real call', async () => {
    const res = await executeMcpTool(
      'mcp_sequential_thinking_sequentialthinking',
      { thought: 'test thought', nextThoughtNeeded: false, thoughtNumber: 1, totalThoughts: 1 },
      USER_CTX,
      { ...userDeps, manager: real, enabledForUser: async (_uid, def) => def.id === 'sequential-thinking' },
    );
    assert.ok(!res.error, `expected success, got ${JSON.stringify(res)}`);
    assert.ok(typeof res.content === 'string' && res.content.length > 0, JSON.stringify(res));
  });
} finally {
  await real.closeAll();
}

// ---------------------------------------------------------------------------
// 5. Config round-trip the spawn path reads (in-memory Firestore fake).
// ---------------------------------------------------------------------------

const fakeStore = new Map<string, unknown>();
class FakeDoc {
  constructor(private docPath: string) {}
  collection(name: string): FakeCollection {
    return new FakeCollection(`${this.docPath}/${name}`);
  }
  async get(): Promise<{ exists: boolean; data: () => unknown }> {
    const v = fakeStore.get(this.docPath);
    return { exists: v !== undefined, data: () => v };
  }
  async set(data: unknown): Promise<void> {
    fakeStore.set(this.docPath, data);
  }
}
class FakeCollection {
  constructor(private colPath: string) {}
  doc(id: string): FakeDoc {
    return new FakeDoc(`${this.colPath}/${id}`);
  }
}
let txChain: Promise<unknown> = Promise.resolve();
const fakeDb = {
  collection(name: string): FakeCollection {
    return new FakeCollection(name);
  },
  // R2-P3-S21-L7: writeMcpConfigDoc is transactional now.
  runTransaction<T>(fn: (tx: { get: (ref: FakeDoc) => Promise<{ exists: boolean; data: () => unknown }>; set: (ref: FakeDoc, data: unknown) => void }) => Promise<T>): Promise<T> {
    const run = txChain.then(() => fn({
      get: (ref) => ref.get(),
      set: (ref, data) => { void ref.set(data); },
    }));
    txChain = run.catch(() => undefined);
    return run;
  },
} as never;
setMcpConfigDbForTests(fakeDb as never);

await check('config: encrypted round-trip — stored doc holds no plaintext', async () => {
  const token = 'sbp_testtoken1234567890';
  await writeMcpConfigDoc('owner-uid-1', 'supabase', { enabled: true, credentials: { accessToken: token, projectRef: 'abcdefghijklmnopqrst' } });
  const doc = await readMcpConfigDoc('owner-uid-1', 'supabase');
  assert.ok(doc);
  assert.strictEqual(doc.enabled, true);
  const raw = JSON.stringify(fakeStore.get('nexus_users/owner-uid-1/mcp/supabase'));
  assert.ok(!raw.includes(token), 'plaintext token must never be stored');
  const creds = await readMcpCredentialsForSpawn('owner-uid-1', 'supabase');
  assert.strictEqual(creds?.accessToken, token);
  assert.strictEqual(creds?.projectRef, 'abcdefghijklmnopqrst');
});

await check('config: enabled defaults — context7 on, supabase off without a token', async () => {
  assert.strictEqual(await mcpServerEnabledForSpawn('user-uid-2', 'context7'), true);
  assert.strictEqual(await mcpServerEnabledForSpawn('user-uid-2', 'supabase'), false);
  assert.strictEqual(await mcpServerEnabledForSpawn('user-uid-2', 'github'), false);
});

await check('config: another user’s doc is never returned', async () => {
  assert.strictEqual(await readMcpConfigDoc('user-uid-2', 'supabase'), null);
  assert.strictEqual(await readMcpCredentialsForSpawn('user-uid-2', 'supabase'), null);
});

// H5 (MCP audit): env credentials are never served without a uid,
// even when the env vars are set — the client-core wrappers refuse a
// null uid themselves, and the slice-E helpers underneath now refuse
// it too (fail closed at the helper level).
await check('H5: env credentials are never returned without a uid', async () => {
  process.env.SUPABASE_ACCESS_TOKEN = 'sbp_envtoken1234567890';
  process.env.MCP_CONTEXT7_ENABLED = 'true';
  try {
    assert.strictEqual(await resolveMcpCredential(null, 'supabase', 'accessToken'), null);
    assert.strictEqual(await isMcpServerEnabledForUser(null, getServerDef('context7')!), false);
    assert.strictEqual(await readMcpCredentialsForSpawn(null, 'supabase'), null);
    assert.strictEqual(await mcpServerEnabledForSpawn(null, 'context7'), false);
  } finally {
    delete process.env.SUPABASE_ACCESS_TOKEN;
    delete process.env.MCP_CONTEXT7_ENABLED;
  }
});
setMcpConfigDbForTests(null);

// ---------------------------------------------------------------------------
// 6. SDK sanity: the Client import the core uses is the real SDK.
// ---------------------------------------------------------------------------

await check('sdk: Client constructs (import surface verified at runtime)', () => {
  const client = new Client({ name: 'nexus-mcp-test', version: '1.0.0' }, { capabilities: {} });
  assert.ok(client);
  void getDefaultEnvironment();
});

setMcpManagerForTests(null);

console.log(`\ntest-mcp-client: ${checks} checks, ${failures.length} failures`);
if (failures.length > 0) {
  for (const f of failures) console.log(`FAIL: ${f}`);
  process.exit(1);
}
console.log('test-mcp-client: PASS');
process.exit(0);
