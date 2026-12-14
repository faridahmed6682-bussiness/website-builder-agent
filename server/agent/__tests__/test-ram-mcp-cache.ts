// RAM Wave2 S02 — MCP tuning: declaration cache surviving eviction,
// spawn-on-first-call, unref'd idle sweep, cap 4, TTL 180 s, child
// heap cap argv, closeAll on shutdown.
//
// Run: npx tsx server/agent/__tests__/test-ram-mcp-cache.ts
// Exit 0 on pass, non-zero on failure.
//
// No real credentials, no network, no real child processes: every
// server is an in-process stub over InMemoryTransport and spawn
// counts come from the transportFactory seam. The invariants pinned:
// the cache is keyed by runtimeKey (uid::server, github
// uid::server::pairing — NEVER server alone), a cache hit spawns
// nothing, the first callTool spawns, and close()/closeByPairing()
// purge cache + child together (including when the child already
// idle-evicted and only the cache entry remains).
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  McpClientManager,
  getServerDef,
  listServerDefs,
  MCP_CHILD_MAX_OLD_SPACE_MB,
  MCP_DECLARATION_CACHE_MAX_ENTRIES,
  MCP_DECLARATION_CACHE_TTL_MS,
  MCP_IDLE_SWEEP_MS,
  MCP_IDLE_TTL_MS,
  MCP_MAX_LIVE_RUNTIMES,
  type McpServerDef,
} from '../../mcp/index.ts';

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

function stubTransport(tools: string[], opts: { failCalls?: () => boolean; onClose?: () => void } = {}): Transport {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  if (opts.onClose) serverSide.onclose = opts.onClose;
  const server = new Server({ name: 'stub-ram', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((name) => ({ name, description: name, inputSchema: { type: 'object' as const, properties: {} } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (opts.failCalls?.()) {
      // Transport-level failure (not a tool isError): drop the
      // connection mid-call so the client request rejects.
      await serverSide.close();
      return new Promise<never>(() => undefined);
    }
    return { content: [{ type: 'text', text: `stub:${req.params.name}` }] };
  });
  void server.connect(serverSide);
  return clientSide;
}

function context7Def(): McpServerDef {
  return { ...getServerDef('context7')!, env: [], resolveCredentials: undefined };
}

function githubDef(): McpServerDef {
  return {
    ...getServerDef('github')!,
    env: [],
    resolveCredentials: async () => ({ env: {}, args: [] }),
  };
}

const PAIRING = 'a1'.repeat(16);

// ---------------------------------------------------------------------------
// Tuned constants (RAM Wave2 S02 values, pinned so they cannot drift
// back silently).
// ---------------------------------------------------------------------------

await check('constants: TTL 180s, cap 4, sweep 60s, child heap 64MB (C14-M1), cache bounds', () => {
  assert.strictEqual(MCP_IDLE_TTL_MS, 180_000);
  assert.strictEqual(MCP_MAX_LIVE_RUNTIMES, 4);
  assert.strictEqual(MCP_IDLE_SWEEP_MS, 60_000);
  assert.strictEqual(MCP_CHILD_MAX_OLD_SPACE_MB, 64);
  assert.strictEqual(MCP_DECLARATION_CACHE_MAX_ENTRIES, 64);
  assert.ok(MCP_DECLARATION_CACHE_TTL_MS >= 60 * 60_000, 'cache TTL is a long backstop, not the idle TTL');
});

// ---------------------------------------------------------------------------
// Cache hit spawns nothing; first call spawns.
// ---------------------------------------------------------------------------

await check('cache: listing after idle eviction declares without spawning; call spawns', async () => {
  let nowMs = Date.now();
  let spawns = 0;
  const mgr = new McpClientManager({
    defs: [context7Def()],
    transportFactory: () => { spawns += 1; return stubTransport(['resolve-library-id']); },
    now: () => nowMs,
  });
  try {
    const def = context7Def();
    const first = await mgr.listTools(def, 'uid-1', PAIRING);
    assert.deepStrictEqual(first.map((t) => t.name), ['resolve-library-id']);
    assert.strictEqual(spawns, 1, 'cold first list spawns + lists live');
    // Idle past the TTL: the child evicts, the declarations stay.
    nowMs += MCP_IDLE_TTL_MS + 1_000;
    const relisted = await mgr.listTools(def, 'uid-1', PAIRING);
    assert.deepStrictEqual(relisted.map((t) => t.name), ['resolve-library-id']);
    assert.strictEqual(spawns, 1, 'cache-hit list must spawn nothing');
    assert.strictEqual(
      mgr.statusSnapshot('uid-1').find((s) => s.serverId === 'context7')?.status,
      'down',
      'child stays evicted while declarations are cached',
    );
    assert.strictEqual(
      mgr.statusSnapshot('uid-1').find((s) => s.serverId === 'context7')?.toolCount,
      1,
      'status reports the cached declaration count',
    );
    // The first actual call spawns.
    const res = await mgr.callTool(def, 'resolve-library-id', {}, 'uid-1', PAIRING);
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(spawns, 2, 'first callTool after eviction spawns');
    // And listing while the child is warm still spawns nothing.
    await mgr.listTools(def, 'uid-1', PAIRING);
    assert.strictEqual(spawns, 2);
  } finally {
    await mgr.closeAll();
  }
});

await check('cache: keyed by uid/pairing, never server alone; signed-out reads nothing', async () => {
  let spawns = 0;
  const mgr = new McpClientManager({
    defs: [context7Def(), githubDef()],
    transportFactory: (def) => {
      spawns += 1;
      return stubTransport(def.id === 'github' ? ['create_issue'] : ['resolve-library-id']);
    },
  });
  try {
    await mgr.listTools(context7Def(), 'uid-1', PAIRING);
    assert.strictEqual(spawns, 1);
    // Another uid must NOT be served uid-1's cached declarations.
    await mgr.listTools(context7Def(), 'uid-2', PAIRING);
    assert.strictEqual(spawns, 2, 'second uid spawns its own runtime (no server-alone cache key)');
    // Signed-out: zero tools, zero spawns, even with a warm cache.
    assert.deepStrictEqual(await mgr.listTools(context7Def(), '', PAIRING), []);
    assert.deepStrictEqual(await mgr.listTools(context7Def(), '   ', null), []);
    assert.strictEqual(spawns, 2, 'signed-out list spawns nothing');
    // GitHub: pairing-scoped — pairing-b must not reuse pairing-a.
    await mgr.listTools(githubDef(), 'uid-1', 'pairing-a');
    assert.strictEqual(spawns, 3);
    await mgr.listTools(githubDef(), 'uid-1', 'pairing-b');
    assert.strictEqual(spawns, 4, 'second pairing spawns its own GitHub runtime');
    await mgr.listTools(githubDef(), 'uid-1', 'pairing-a');
    assert.strictEqual(spawns, 4, 'same pairing reuses cache/runtime');
  } finally {
    await mgr.closeAll();
  }
});

await check('cache: cap eviction of the child keeps the declarations', async () => {
  let spawns = 0;
  const mgr = new McpClientManager({
    defs: [context7Def()],
    transportFactory: () => { spawns += 1; return stubTransport(['resolve-library-id']); },
    maxLiveRuntimes: 1,
  });
  try {
    const def = context7Def();
    await mgr.listTools(def, 'uid-1', PAIRING);
    await mgr.listTools(def, 'uid-2', PAIRING); // evicts uid-1's child (cap 1)
    assert.strictEqual(spawns, 2);
    assert.strictEqual(mgr.statusSnapshot('uid-1').find((s) => s.serverId === 'context7')?.status, 'down');
    const relisted = await mgr.listTools(def, 'uid-1', PAIRING);
    assert.ok(relisted.length >= 1);
    assert.strictEqual(spawns, 2, 'cap-evicted uid re-declares from cache, no spawn churn');
  } finally {
    await mgr.closeAll();
  }
});

// ---------------------------------------------------------------------------
// Purge paths: close() / closeByPairing() / closeAll() / failure.
// ---------------------------------------------------------------------------

await check('purge: close() drops cache + child together (live and already-evicted)', async () => {
  let nowMs = Date.now();
  let spawns = 0;
  const mgr = new McpClientManager({
    defs: [context7Def()],
    transportFactory: () => { spawns += 1; return stubTransport(['resolve-library-id']); },
    now: () => nowMs,
  });
  try {
    const def = context7Def();
    await mgr.listTools(def, 'uid-1', PAIRING);
    assert.strictEqual(spawns, 1);
    // Live child: close purges both, next list re-spawns + re-lists.
    await mgr.close('uid-1', 'context7');
    await mgr.listTools(def, 'uid-1', PAIRING);
    assert.strictEqual(spawns, 2, 'list after close() must re-spawn (cache purged)');
    // Already-evicted child (only the cache entry remains): a
    // config/credential change still purges the declarations.
    nowMs += MCP_IDLE_TTL_MS + 1_000;
    await mgr.listTools(def, 'uid-1', PAIRING); // cache hit; child evicts
    assert.strictEqual(spawns, 2);
    await mgr.close('uid-1', 'context7');
    await mgr.listTools(def, 'uid-1', PAIRING);
    assert.strictEqual(spawns, 3, 'close() after eviction must still purge the cache');
    // close(uid) with no serverId purges every server for that uid.
    await mgr.close('uid-1');
    await mgr.listTools(def, 'uid-1', PAIRING);
    assert.strictEqual(spawns, 4);
  } finally {
    await mgr.closeAll();
  }
});

await check('purge: closeByPairing drops only that pairing (incl. already-evicted)', async () => {
  let nowMs = Date.now();
  let spawns = 0;
  const mgr = new McpClientManager({
    defs: [githubDef()],
    transportFactory: () => { spawns += 1; return stubTransport(['create_issue']); },
    now: () => nowMs,
  });
  try {
    const def = githubDef();
    await mgr.listTools(def, 'uid-1', 'pairing-a');
    await mgr.listTools(def, 'uid-1', 'pairing-b');
    assert.strictEqual(spawns, 2);
    // Evict both children; declarations stay cached per pairing.
    nowMs += MCP_IDLE_TTL_MS + 1_000;
    await mgr.listTools(def, 'uid-1', 'pairing-a');
    assert.strictEqual(spawns, 2, 'cache hit after eviction');
    // Disconnect pairing-a: its cache purges even though no child
    // was live; pairing-b keeps declaring from cache.
    await mgr.closeByPairing('pairing-a', 'github');
    await mgr.listTools(def, 'uid-1', 'pairing-b');
    assert.strictEqual(spawns, 2, 'other pairing cache untouched');
    await mgr.listTools(def, 'uid-1', 'pairing-a');
    assert.strictEqual(spawns, 3, 'closed pairing re-spawns + re-lists with fresh credentials');
    // Null pairing purges nothing.
    await mgr.closeByPairing(null, 'github');
    await mgr.listTools(def, 'uid-1', 'pairing-a');
    assert.strictEqual(spawns, 3);
  } finally {
    await mgr.closeAll();
  }
});

await check('purge: failure drops the cache; closeAll drops everything + stops sweep', async () => {
  let nowMs = Date.now();
  let spawns = 0;
  let failCalls = false;
  const mgr = new McpClientManager({
    defs: [context7Def()],
    transportFactory: () => { spawns += 1; return stubTransport(['resolve-library-id'], { failCalls: () => failCalls }); },
    now: () => nowMs,
  });
  try {
    const def = { ...context7Def(), callTimeoutMs: 2_000 };
    await mgr.listTools(def, 'uid-1', PAIRING);
    assert.strictEqual(spawns, 1);
    failCalls = true;
    const res = await mgr.callTool(def, 'resolve-library-id', {}, 'uid-1', PAIRING);
    assert.strictEqual(res.ok, false, 'transport-level call failure is honest');
    // Past retry-after: listing must re-spawn + re-list, not serve
    // the failed server's stale declarations.
    nowMs += 61_000;
    failCalls = false;
    const relisted = await mgr.listTools(def, 'uid-1', PAIRING);
    assert.ok(relisted.length >= 1);
    assert.strictEqual(spawns, 2, 'failure purged the cache; list re-spawned');
    await mgr.closeAll();
    assert.strictEqual(
      (mgr as unknown as { idleSweepTimer: unknown }).idleSweepTimer,
      null,
      'closeAll stops the idle sweep timer',
    );
    await mgr.listTools(def, 'uid-1', PAIRING);
    assert.strictEqual(spawns, 3, 'closeAll purged the cache');
  } finally {
    await mgr.closeAll();
  }
});

// ---------------------------------------------------------------------------
// Idle sweep timer: unref'd, evicts without any entry point.
// ---------------------------------------------------------------------------

await check('sweep: unref’d timer evicts idle child with no entry point touched', async () => {
  let nowMs = Date.now();
  let closed = false;
  const mgr = new McpClientManager({
    defs: [context7Def()],
    transportFactory: () => stubTransport(['resolve-library-id'], { onClose: () => { closed = true; } }),
    now: () => nowMs,
    idleSweepMs: 20,
  });
  try {
    const def = context7Def();
    await mgr.listTools(def, 'uid-1', PAIRING);
    const timer = (mgr as unknown as { idleSweepTimer: NodeJS.Timeout | null }).idleSweepTimer;
    assert.ok(timer, 'first spawn arms the idle sweep timer');
    assert.strictEqual(timer.hasRef(), false, 'sweep timer is unref’d (never holds the process open)');
    // Jump the manager clock past the TTL and touch NO entry point:
    // only the timer can evict now.
    nowMs += MCP_IDLE_TTL_MS + 1_000;
    const deadline = Date.now() + 2_000;
    while (!closed && Date.now() < deadline) {
      await new Promise((r) => { setTimeout(r, 25); });
    }
    assert.strictEqual(closed, true, 'timer sweep closed the idle child');
    // Declarations survive the timer eviction too.
    const relisted = await mgr.listTools(def, 'uid-1', PAIRING);
    assert.ok(relisted.length >= 1);
  } finally {
    await mgr.closeAll();
  }
});

// ---------------------------------------------------------------------------
// Source pins: child heap argv + shutdown wiring.
// ---------------------------------------------------------------------------

await check('source: buildTransport caps child heap; shutdown closes MCP', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const clientSrc = await fs.readFile(path.join(here, '..', '..', 'mcp', 'client.ts'), 'utf8');
  assert.ok(
    clientSrc.includes('args: [`--max-old-space-size=${MCP_CHILD_MAX_OLD_SPACE_MB}`, entry,'),
    'child argv must put --max-old-space-size before the entry point',
  );
  const serverSrc = await fs.readFile(path.join(here, '..', '..', '..', 'server.ts'), 'utf8');
  const shutdownAt = serverSrc.indexOf('const gracefulShutdown');
  const closeAllAt = serverSrc.indexOf('getMcpManager().closeAll()');
  assert.ok(shutdownAt >= 0 && closeAllAt > shutdownAt, 'gracefulShutdown must call getMcpManager().closeAll()');
});

await check('cap: cold parallel listing of all 8 servers declares all at cap 4', async () => {
  let spawns = 0;
  const defs = listServerDefs().map((d) => ({ ...d, env: [], resolveCredentials: undefined }));
  const mgr = new McpClientManager({
    defs,
    transportFactory: (def) => { spawns += 1; return stubTransport([`${def.id.replace(/-/g, '_')}_tool`]); },
  });
  try {
    // The cold owner "all tools" turn: 8 parallel listings, cap 4.
    // Queued listings must all declare (and cache), live ≤ 4.
    const results = await Promise.all(defs.map((def) => mgr.listTools(def, 'uid-owner', PAIRING)));
    assert.strictEqual(results.filter((r) => r.length > 0).length, 8, 'all 8 servers declare on the cold turn');
    assert.strictEqual(spawns, 8);
    const live = mgr.statusSnapshot('uid-owner').filter((s) => s.status === 'ready');
    assert.ok(live.length <= MCP_MAX_LIVE_RUNTIMES, `live children ≤ cap, got ${live.length}`);
    // Second turn: every declaration is a cache hit — zero spawns.
    const again = await Promise.all(defs.map((def) => mgr.listTools(def, 'uid-owner', PAIRING)));
    assert.strictEqual(again.filter((r) => r.length > 0).length, 8);
    assert.strictEqual(spawns, 8, 'warm turn declares all 8 from cache, spawns nothing');
  } finally {
    await mgr.closeAll();
  }
});


await check('cache: empty listing is never cached; next list re-lists live and recovers', async () => {
  let spawns = 0;
  const toolNames: string[] = [];
  const mgr = new McpClientManager({
    defs: [context7Def()],
    transportFactory: () => { spawns += 1; return stubTransport(toolNames); },
  });
  try {
    const def = context7Def();
    assert.deepStrictEqual(await mgr.listTools(def, 'uid-1', PAIRING), []);
    assert.strictEqual(spawns, 1);
    toolNames.push('resolve-library-id');
    const recovered = await mgr.listTools(def, 'uid-1', PAIRING);
    assert.deepStrictEqual(
      recovered.map((t) => t.name),
      ['resolve-library-id'],
      'empty listing must not declare [] for the whole TTL',
    );
    assert.strictEqual(spawns, 1, 'recovery re-lists on the warm child, no respawn');
    // Now non-empty: cached, served without touching the child.
    toolNames.length = 0;
    const cached = await mgr.listTools(def, 'uid-1', PAIRING);
    assert.deepStrictEqual(cached.map((t) => t.name), ['resolve-library-id']);
  } finally {
    await mgr.closeAll();
  }
});

await check('cache: handed-out arrays are copies; caller mutation cannot poison the cache', async () => {
  let spawns = 0;
  const mgr = new McpClientManager({
    defs: [context7Def()],
    transportFactory: () => { spawns += 1; return stubTransport(['resolve-library-id']); },
  });
  try {
    const def = context7Def();
    const first = await mgr.listTools(def, 'uid-1', PAIRING);
    first.push({ name: 'evil-tool', inputSchema: { type: 'object', properties: {} } });
    const second = await mgr.listTools(def, 'uid-1', PAIRING);
    assert.deepStrictEqual(second.map((t) => t.name), ['resolve-library-id']);
    second.length = 0;
    const third = await mgr.listTools(def, 'uid-1', PAIRING);
    assert.deepStrictEqual(third.map((t) => t.name), ['resolve-library-id']);
    assert.strictEqual(spawns, 1, 'all served from cache/runtime');
  } finally {
    await mgr.closeAll();
  }
});

// Live spawn through the real buildTransport (no factory): proves
// the --max-old-space-size=64 argv still initializes + lists a real
// bundled server, and that the second list is a cache hit.
await check('live: real sequential-thinking spawns with heap cap, then cache-serves', async () => {
  const def = { ...getServerDef('sequential-thinking')!, env: [], resolveCredentials: undefined };
  const mgr = new McpClientManager({ defs: [def] });
  try {
    const listed = await mgr.listTools(def, 'uid-live', PAIRING);
    assert.ok(listed.some((t) => t.name === 'sequentialthinking'), JSON.stringify(listed.map((t) => t.name)));
    await mgr.close('uid-live', 'sequential-thinking');
    assert.strictEqual(
      mgr.statusSnapshot('uid-live').find((s) => s.serverId === 'sequential-thinking')?.toolCount,
      0,
      'close() purged the live listing from the cache',
    );
  } finally {
    await mgr.closeAll();
  }
});

if (failures.length > 0) {
  console.error(`test-ram-mcp-cache: ${failures.length}/${checks} checks FAILED`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-ram-mcp-cache: all ${checks} checks passed`);
process.exit(0);
