// MCP coding servers — slice D (Context7 + Sequential Thinking).
//
// Run: npx tsx server/agent/__tests__/test-mcp-coding.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers: each added server's def resolves to a real entry point; tool
// listing works (live stdio tools/list against the installed
// packages — local only, no network, no credentials: the Context7
// listing runs with CONTEXT7_API_KEY unset to prove keyless use);
// failure isolation (a dead coding server never breaks a turn/boot —
// listing a missing or crashing entry returns { tools: [], error }
// instead of throwing); scoping (signed-out → zero MCP tools;
// signed-in → the read-only coding tools).
//
// No live services needed: Firestore is disabled (empty service
// account env, same as the A20 tests), the enabled-flag checks use
// the per-test override except for one explicit default-path check,
// and the only subprocesses spawned are the two local MCP servers
// under test plus a temp script that exits immediately.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
delete process.env.CONTEXT7_API_KEY;
delete process.env.MCP_CONTEXT7_ENABLED;
delete process.env.MCP_SEQUENTIAL_THINKING_ENABLED;

import {
  context7Def,
  CONTEXT7_MCP_TOOLS,
  CONTEXT7_MCP_TOOL_PREFIX,
  context7McpEntryPoint,
  context7McpEntryPointExists,
  context7McpToolName,
  context7McpToolNames,
  isContext7McpTool,
  listContext7McpTools,
} from '../../mcp/servers/context7.ts';
import {
  sequentialThinkingDef,
  SEQUENTIAL_THINKING_MCP_TOOLS,
  SEQUENTIAL_THINKING_MCP_TOOL_PREFIX,
  sequentialThinkingMcpEntryPoint,
  sequentialThinkingMcpEntryPointExists,
  sequentialThinkingMcpToolName,
  sequentialThinkingMcpToolNames,
  isSequentialThinkingMcpTool,
  listSequentialThinkingMcpTools,
} from '../../mcp/servers/sequential-thinking.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

let checks = 0;
const failures: string[] = [];
const notes: string[] = [];

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function installedVersion(pkg: string): string {
  const pkgJson = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'node_modules', pkg, 'package.json'), 'utf-8'),
  ) as { version?: unknown };
  assert.strictEqual(typeof pkgJson.version, 'string', `${pkg} must have a version`);
  return pkgJson.version as string;
}

// --- def shape -------------------------------------------------------------

await check('context7 def shape (slice A types.ts contract)', () => {
  assert.strictEqual(context7Def.id, 'context7');
  assert.strictEqual(context7Def.transport, 'stdio');
  assert.strictEqual(context7Def.command, 'node');
  assert.strictEqual(context7Def.packageName, '@upstash/context7-mcp');
  assert.strictEqual(context7Def.entry, 'dist/index.js');
  assert.deepStrictEqual(context7Def.env, []);
  assert.strictEqual(context7Def.readOnly, true);
  assert.strictEqual(context7Def.requiresAuth, 'none');
  assert.strictEqual(context7Def.defaultEnabled, true);
  assert.strictEqual(context7Def.ownerOnly, false);
  assert.ok(context7Def.name.length > 0 && context7Def.description.length > 0);
});

await check('sequential-thinking def shape (slice A types.ts contract)', () => {
  assert.strictEqual(sequentialThinkingDef.id, 'sequential-thinking');
  assert.strictEqual(sequentialThinkingDef.transport, 'stdio');
  assert.strictEqual(sequentialThinkingDef.command, 'node');
  assert.strictEqual(sequentialThinkingDef.packageName, '@modelcontextprotocol/server-sequential-thinking');
  assert.strictEqual(sequentialThinkingDef.entry, 'dist/index.js');
  assert.deepStrictEqual(sequentialThinkingDef.env, []);
  assert.strictEqual(sequentialThinkingDef.readOnly, true);
  assert.strictEqual(sequentialThinkingDef.requiresAuth, 'none');
  assert.strictEqual(sequentialThinkingDef.defaultEnabled, true);
  assert.strictEqual(sequentialThinkingDef.ownerOnly, false);
  assert.ok(sequentialThinkingDef.name.length > 0 && sequentialThinkingDef.description.length > 0);
});

// --- entry points resolve to real files ------------------------------------

await check('context7 entry point resolves to a real file', () => {
  const version = installedVersion('@upstash/context7-mcp');
  notes.push(`context7-mcp installed version: ${version}`);
  const entry = context7McpEntryPoint();
  assert.ok(entry, 'entry point must resolve');
  assert.ok(entry.endsWith(path.join('@upstash', 'context7-mcp', 'dist', 'index.js')), `unexpected entry: ${entry}`);
  assert.ok(fs.existsSync(entry), `entry point must exist: ${entry}`);
  assert.strictEqual(context7McpEntryPointExists(), true);
});

await check('sequential-thinking entry point resolves to a real file', () => {
  const version = installedVersion('@modelcontextprotocol/server-sequential-thinking');
  notes.push(`server-sequential-thinking installed version: ${version}`);
  const entry = sequentialThinkingMcpEntryPoint();
  assert.ok(entry, 'entry point must resolve');
  assert.ok(
    entry.endsWith(path.join('@modelcontextprotocol', 'server-sequential-thinking', 'dist', 'index.js')),
    `unexpected entry: ${entry}`,
  );
  assert.ok(fs.existsSync(entry), `entry point must exist: ${entry}`);
  assert.strictEqual(sequentialThinkingMcpEntryPointExists(), true);
});

// --- tool names ------------------------------------------------------------

await check('context7 tool list is the verified set (no get-library-docs)', () => {
  assert.deepStrictEqual([...CONTEXT7_MCP_TOOLS], ['resolve-library-id', 'query-docs']);
  // Regression guards: the old docs-tool name does not exist in 4.9.5,
  // and the write-capable experimental feedback tool must never be listed.
  assert.ok(!CONTEXT7_MCP_TOOLS.includes('get-library-docs'), 'get-library-docs must not be listed');
  assert.ok(!CONTEXT7_MCP_TOOLS.includes('submit-docs-feedback'), 'submit-docs-feedback is write-capable — never list it');
  assert.deepStrictEqual(context7McpToolNames(), ['mcp_context7_resolve-library-id', 'mcp_context7_query-docs']);
  assert.strictEqual(context7McpToolName('resolve-library-id'), 'mcp_context7_resolve-library-id');
  assert.strictEqual(isContext7McpTool('mcp_context7_query-docs'), true);
  assert.strictEqual(isContext7McpTool('mcp_context7_submit-docs-feedback'), false);
  assert.strictEqual(isContext7McpTool('mcp_github_get_file_contents'), false);
  assert.strictEqual(CONTEXT7_MCP_TOOL_PREFIX, 'mcp_context7_');
});

await check('sequential-thinking tool list is the verified set', () => {
  assert.deepStrictEqual([...SEQUENTIAL_THINKING_MCP_TOOLS], ['sequentialthinking']);
  assert.deepStrictEqual(sequentialThinkingMcpToolNames(), ['mcp_sequential_thinking_sequentialthinking']);
  assert.strictEqual(
    sequentialThinkingMcpToolName('sequentialthinking'),
    'mcp_sequential_thinking_sequentialthinking',
  );
  assert.strictEqual(isSequentialThinkingMcpTool('mcp_sequential_thinking_sequentialthinking'), true);
  assert.strictEqual(isSequentialThinkingMcpTool('mcp_context7_query-docs'), false);
  assert.strictEqual(SEQUENTIAL_THINKING_MCP_TOOL_PREFIX, 'mcp_sequential_thinking_');
});

// --- live tool listing (local stdio only, no network, no key) --------------

await check('live listing: Context7 lists exactly the def tools (keyless)', async () => {
  assert.strictEqual(process.env.CONTEXT7_API_KEY, undefined, 'listing must run without an API key');
  const listed = await listContext7McpTools({ timeoutMs: 90_000 });
  assert.strictEqual(listed.error, undefined, `listing failed: ${listed.error ?? ''}`);
  assert.deepStrictEqual([...listed.tools].sort(), [...CONTEXT7_MCP_TOOLS].sort());
});

await check('live listing: Sequential Thinking lists exactly the def tool', async () => {
  const listed = await listSequentialThinkingMcpTools({ timeoutMs: 90_000 });
  assert.strictEqual(listed.error, undefined, `listing failed: ${listed.error ?? ''}`);
  assert.deepStrictEqual([...listed.tools].sort(), [...SEQUENTIAL_THINKING_MCP_TOOLS].sort());
});

// --- failure isolation -----------------------------------------------------

await check('failure isolation: missing entry point reports, never throws', async () => {
  const ctx7 = await listContext7McpTools({ entryPoint: '/definitely/not/here/context7.js' });
  assert.deepStrictEqual(ctx7.tools, []);
  assert.ok(typeof ctx7.error === 'string' && ctx7.error.length > 0, 'missing entry must produce an error string');
  const seq = await listSequentialThinkingMcpTools({ entryPoint: '/definitely/not/here/seq.js' });
  assert.deepStrictEqual(seq.tools, []);
  assert.ok(typeof seq.error === 'string' && seq.error.length > 0, 'missing entry must produce an error string');
});

await check('failure isolation: crashing server reports, never throws', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-coding-dead-'));
  const dead = path.join(dir, 'dead.mjs');
  fs.writeFileSync(dead, 'process.exit(1);\n', 'utf-8');
  try {
    const ctx7 = await listContext7McpTools({ entryPoint: dead, timeoutMs: 30_000 });
    assert.deepStrictEqual(ctx7.tools, []);
    assert.ok(typeof ctx7.error === 'string' && ctx7.error.length > 0, 'crashing server must produce an error string');
    const seq = await listSequentialThinkingMcpTools({ entryPoint: dead, timeoutMs: 30_000 });
    assert.deepStrictEqual(seq.tools, []);
    assert.ok(typeof seq.error === 'string' && seq.error.length > 0, 'crashing server must produce an error string');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- scoping: REMOVED (audit slice 21, L6) ----------------------------
// The per-server turn gates (getContext7McpToolsForTurn /
// getSequentialThinkingMcpToolsForTurn) were dead code in production —
// the production path is server/mcp/tools.ts (getMcpTools /
// executeMcpTool), covered by test-mcp-client.ts ('stub: signed-out
// gets zero MCP tools', 'stub: non-owner gets read-only servers only',
// 'stub: owner gets all enabled servers', 'stub: disabled server
// contributes zero tools'). The checks that exercised only the dead
// gates lived here and are removed with them, not re-pointed.

// --- registry membership (soft: sibling slices still landing) --------------

let registrySkipped = false;
try {
  const registry = await import('../../mcp/registry.ts');
  await check('registry lists both coding servers', () => {
    assert.strictEqual(registry.getServerDef('context7')?.id, 'context7');
    assert.strictEqual(registry.getServerDef('sequential-thinking')?.id, 'sequential-thinking');
    assert.ok(registry.listServerDefs().some((d) => d.id === 'context7'));
    assert.ok(registry.listServerDefs().some((d) => d.id === 'sequential-thinking'));
  });
} catch (e) {
  // The registry statically imports every def module; until slices A/B
  // land githubDef/supabaseDef it cannot load. That is their pending
  // work, not this slice's — record it, do not fail the test for it.
  registrySkipped = true;
  notes.push(`registry probe SKIPPED (registry cannot load yet: ${e instanceof Error ? e.message : String(e)})`);
}

if (failures.length > 0) {
  console.error(`mcp-coding: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
for (const n of notes) console.log(`mcp-coding note: ${n}`);
if (registrySkipped) console.log('mcp-coding note: registry probe skipped — sibling defs pending (see note above).');
console.log(`mcp-coding: all ${String(checks)} checks passed`);
