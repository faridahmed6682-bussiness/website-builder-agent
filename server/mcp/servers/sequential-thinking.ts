// Sequential Thinking MCP server definition — slice D (coding MCPs,
// MCP build).
//
// Structured step-by-step reasoning for planning and debugging, via
// the upstream @modelcontextprotocol/server-sequential-thinking
// package (2.2.1, installed as a repo dependency), spawned per-turn
// over stdio with `node <entry>` — NEVER npx, never a runtime
// download. Slice A owns the MCP client core (server/mcp/: registry,
// client, types); this file owns the Sequential Thinking server
// definition, its verified tool list, and the read-only turn gate the
// client calls before registering any mcp_sequential_thinking_* tool.
//
// CONTRACT NOTE — the slice brief described the def as
// { transport, command, args: [entryPoint], env: {} }; slice A's
// server/mcp/types.ts (the landed contract) instead uses
// { packageName, entry, env?: McpEnvSpec[] } with the entry resolved
// by server/mcp/resolveEntry.ts. This file follows types.ts — the
// coordinator reconciles the brief text at integration. No behaviour
// difference: the spawn is still exactly `node <resolved entry>`.
//
// TOOL NAME — verified live 2026-12-06 by spawning the installed
// package over stdio and calling tools/list (the repo test
// test-mcp-coding.ts repeats this listing): the server lists exactly
// one tool, "sequentialthinking". It is a pure reasoning tool — the
// model passes a thought and gets structured thinking back; it has no
// side effects on any system, so it is read-only in the same sense as
// Context7's docs tools.
//
// AUTH — none. The package takes no API key and no env vars; the def
// env is []. Its README/config is just `node dist/index.js` over stdio.
//
// NODE VERSION FLAG (B25-M4/C25-H1) — the package's engines field
// requires node >=24; render.yaml/CI/.nvmrc now pin Node 24.22.1
// (the whole-tree intersection), so it is ON by default in
// production. defaultEnabled stays gated on the runtime major for
// older local runtimes (MCP_SEQUENTIAL_THINKING_ENABLED=true still
// overrides, at the operator's risk); the env-default enable path
// applies the same gate (configRoutes sequentialThinkingDefaultEnabled).
//
// SCOPING — read-only, ownerOnly: false: any SIGNED-IN user gets the
// tool; a signed-out visitor gets zero MCP tools (server/mcp/tools.ts
// gates this — the per-server turn gate that used to live here was
// removed as dead code, audit slice 21 L6). The client derives
// "signed in" from the verified Google identity for the turn's pairing
// (getGoogleIdentity).
//
// FAILURE ISOLATION — a dead Sequential Thinking server (bad entry
// point, spawn failure, tools/list timeout) must never break a turn or
// boot: the client proceeds without the tool.
// listSequentialThinkingMcpTools() never throws — it reports a listing
// failure as { tools: [], error } instead.
import fs from 'node:fs';
import { resolveServerEntry } from '../resolveEntry.ts';
import type { McpStdioServerDef } from '../types.ts';

// ---------------------------------------------------------------------------
// Server definition (slice A types.ts contract)
// ---------------------------------------------------------------------------

export const sequentialThinkingDef: McpStdioServerDef = {
  id: 'sequential-thinking',
  name: 'Sequential Thinking',
  description:
    'Step-by-step reasoning helper for planning and debugging — a structured thinking tool with no side effects. Read-only; no API key needed.',
  transport: 'stdio',
  command: 'node',
  packageName: '@modelcontextprotocol/server-sequential-thinking',
  entry: 'dist/index.js',
  env: [],
  readOnly: true,
  requiresAuth: 'none',
  // B25-M4: upstream requires Node >=24; Render/CI pin 24.22.1.
  defaultEnabled: Number(process.versions.node.split('.')[0]) >= 24,
  ownerOnly: false,
};

/** The resolved stdio entry point, or null when the package is not
 * installed. Canonical resolver (server/mcp/resolveEntry.ts): the
 * package has no "exports" map blocking the subpath, so
 * require.resolve('@modelcontextprotocol/server-sequential-thinking/dist/index.js')
 * is used. */
export function sequentialThinkingMcpEntryPoint(): string | null {
  return resolveServerEntry(sequentialThinkingDef);
}

export function sequentialThinkingMcpEntryPointExists(): boolean {
  const entry = sequentialThinkingMcpEntryPoint();
  return entry !== null && fs.existsSync(entry);
}

/** Tools verified live in
 * node_modules/@modelcontextprotocol/server-sequential-thinking 2.2.1
 * (stdio tools/list, 2026-12-06): exactly this one tool. */
export const SEQUENTIAL_THINKING_MCP_TOOLS: readonly string[] = Object.freeze([
  'sequentialthinking',
]);

/** Prefix the MCP client registers Sequential Thinking tools under. */
export const SEQUENTIAL_THINKING_MCP_TOOL_PREFIX = 'mcp_sequential_thinking_';

/** The client-facing name of a Sequential Thinking tool. */
export function sequentialThinkingMcpToolName(tool: string): string {
  return `${SEQUENTIAL_THINKING_MCP_TOOL_PREFIX}${tool}`;
}

/** All tools under their client-facing names. */
export function sequentialThinkingMcpToolNames(): string[] {
  return SEQUENTIAL_THINKING_MCP_TOOLS.map((t) => sequentialThinkingMcpToolName(t));
}

/** True when a client-facing tool name belongs to the Sequential
 * Thinking MCP server. */
export function isSequentialThinkingMcpTool(name: string): boolean {
  return typeof name === 'string' && name.startsWith(SEQUENTIAL_THINKING_MCP_TOOL_PREFIX)
    && (SEQUENTIAL_THINKING_MCP_TOOLS as readonly string[]).includes(
      name.slice(SEQUENTIAL_THINKING_MCP_TOOL_PREFIX.length),
    );
}

// ---------------------------------------------------------------------------
// Live tool listing — verifies the def against the real server
// ---------------------------------------------------------------------------

export interface SequentialThinkingMcpListResult {
  /** Tool names the spawned server actually listed (bare, unprefixed). */
  tools: string[];
  /** Set when the server could not be listed at all (spawn/list error). */
  error?: string;
}

/**
 * Spawn the installed Sequential Thinking server over stdio and list
 * its tools. Used by the repo test to prove the def's tool list
 * matches reality. The listing itself needs no network and no API
 * key. Never throws: a missing entry point or a spawn/list failure
 * returns { tools: [], error } — a dead coding server must never
 * break a turn or boot; the caller treats an error result as "server
 * down, proceed without it". The caller owns the timeout (default
 * 60s) so a hung server cannot hang the turn. No secret is ever in
 * the error string.
 */
export async function listSequentialThinkingMcpTools(options?: {
  entryPoint?: string | null;
  timeoutMs?: number;
}): Promise<SequentialThinkingMcpListResult> {
  const entry = options?.entryPoint ?? sequentialThinkingMcpEntryPoint();
  if (!entry || !fs.existsSync(entry)) {
    return { tools: [], error: `Sequential Thinking MCP entry point is missing: ${entry ?? '(unresolved)'}` };
  }
  const timeoutMs = options?.timeoutMs ?? 60_000;
  try {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const transport = new StdioClientTransport({
      command: 'node',
      args: [entry],
      stderr: 'ignore',
    });
    const client = new Client({ name: 'mcp-sequential-thinking-list', version: '1.0.0' }, { capabilities: {} });
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Sequential Thinking MCP tools/list timed out')), timeoutMs);
      });
      const listed = await Promise.race([
        (async () => {
          await client.connect(transport);
          return await client.listTools();
        })(),
        timeout,
      ]);
      return { tools: listed.tools.map((t) => t.name) };
    } finally {
      if (timer) clearTimeout(timer);
      try { await client.close(); } catch { /* already down — fine */ }
    }
  } catch (e) {
    return { tools: [], error: `Sequential Thinking MCP list failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// ---------------------------------------------------------------------------
// Turn gating — REMOVED (audit slice 21, L6). This module used to carry
// a per-server turn gate (getSequentialThinkingMcpToolsForTurn) that
// duplicated the production path in server/mcp/tools.ts (getMcpTools /
// executeMcpTool) but was never called in production, so the two could
// drift silently. Turn scoping lives in tools.ts only now.
// ---------------------------------------------------------------------------
