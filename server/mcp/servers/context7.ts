// Context7 MCP server definition — slice D (coding MCPs, MCP build).
//
// Up-to-date library documentation for the coder, via the upstream
// @upstash/context7-mcp package (4.9.5, installed as a repo dependency),
// spawned per-turn over stdio with `node <entry>` — NEVER npx, never a
// runtime download. Slice A owns the MCP client core (server/mcp/:
// registry, client, types); this file owns the Context7 server
// definition, its verified tool list, and the read-only turn gate the
// client calls before registering any mcp_context7_* tool.
//
// CONTRACT NOTE — the slice brief described the def as
// { transport, command, args: [entryPoint], env: {} }; slice A's
// server/mcp/types.ts (the landed contract) instead uses
// { packageName, entry, env?: McpEnvSpec[] } with the entry resolved
// by server/mcp/resolveEntry.ts. This file follows types.ts — the
// coordinator reconciles the brief text at integration. No behaviour
// difference: the spawn is still exactly `node <resolved entry>`.
//
// TOOL NAMES — verified live 2026-12-06 by spawning the installed
// package over stdio and calling tools/list (the repo test
// test-mcp-coding.ts repeats this listing): the server lists exactly
// ["resolve-library-id", "query-docs"]. The name "get-library-docs"
// does NOT exist in context7-mcp 4.9.5 — older docs/blogs use it, but
// this version renamed the docs tool to "query-docs". Do not re-add
// get-library-docs without re-listing tools from the installed package.
//
// READ-ONLY — both listed tools only read: resolve-library-id maps a
// library name to a Context7 id, query-docs fetches version-specific
// docs/examples. Neither writes anything, anywhere. The package also
// ships EXPERIMENTAL tools (get-upgrade-guide, submit-docs-feedback,
// and the code-tools bundle: grep-code, glob-code, read-code,
// find-symbol) that are OFF by default and are NOT listed here:
// submit-docs-feedback is WRITE-capable (it sends feedback to
// Context7), so it must never be enabled by flipping
// CONTEXT7_EXPERIMENTAL / --experimental on this server. If an
// experimental tool is ever wanted, it needs its own audit + def.
//
// AUTH — none required for basic use, verified from the package README
// (Requirements: "Context7 API Key (Optional) for higher rate limits
// and private repositories") and from the live listing, which ran with
// no key set. The def env is therefore [] (keyless): no credential
// field exists for context7 in the config surface either
// (server/mcp/configRoutes.ts lists zero credential fields for it). An
// operator who wants the higher rate limits can add an optional
// CONTEXT7_API_KEY env spec later — it must never come from user
// input, never be stored in a config doc, and never be logged.
//
// SCOPING — read-only, ownerOnly: false: any SIGNED-IN user gets the
// tools; a signed-out visitor gets zero MCP tools (server/mcp/tools.ts
// gates this — the per-server turn gate that used to live here was
// removed as dead code, audit slice 21 L6). The client derives
// "signed in" from the verified Google identity for the turn's pairing
// (getGoogleIdentity).
//
// FAILURE ISOLATION — a dead Context7 server (bad entry point, spawn
// failure, tools/list timeout) must never break a turn or boot: the
// client proceeds without the tools. listContext7McpTools() never
// throws — it reports a listing failure as { tools: [], error } instead.
import fs from 'node:fs';
import { resolveServerEntry } from '../resolveEntry.ts';
import type { McpStdioServerDef } from '../types.ts';

// ---------------------------------------------------------------------------
// Server definition (slice A types.ts contract)
// ---------------------------------------------------------------------------

export const context7Def: McpStdioServerDef = {
  id: 'context7',
  name: 'Context7',
  description:
    'Up-to-date, version-specific library documentation and code examples for the coder — resolve a library id, then fetch its docs. Read-only; no API key needed for basic use.',
  transport: 'stdio',
  command: 'node',
  packageName: '@upstash/context7-mcp',
  entry: 'dist/index.js',
  env: [],
  readOnly: true,
  requiresAuth: 'none',
  defaultEnabled: true,
  ownerOnly: false,
};

/** The resolved stdio entry point, or null when the package is not
 * installed. Canonical resolver (server/mcp/resolveEntry.ts): the
 * package has no "exports" map blocking the subpath, so
 * require.resolve('@upstash/context7-mcp/dist/index.js') is used. */
export function context7McpEntryPoint(): string | null {
  return resolveServerEntry(context7Def);
}

export function context7McpEntryPointExists(): boolean {
  const entry = context7McpEntryPoint();
  return entry !== null && fs.existsSync(entry);
}

/** Tools verified live in node_modules/@upstash/context7-mcp 4.9.5
 * (stdio tools/list, 2026-12-06): exactly these two, both read-only.
 * "get-library-docs" is NOT a tool in this version — see header. */
export const CONTEXT7_MCP_TOOLS: readonly string[] = Object.freeze([
  'resolve-library-id',
  'query-docs',
]);

/** Prefix the MCP client registers Context7 tools under. */
export const CONTEXT7_MCP_TOOL_PREFIX = 'mcp_context7_';

/** The client-facing name of a Context7 tool. */
export function context7McpToolName(tool: string): string {
  return `${CONTEXT7_MCP_TOOL_PREFIX}${tool}`;
}

/** All tools under their client-facing names. */
export function context7McpToolNames(): string[] {
  return CONTEXT7_MCP_TOOLS.map((t) => context7McpToolName(t));
}

/** True when a client-facing tool name belongs to the Context7 MCP server. */
export function isContext7McpTool(name: string): boolean {
  return typeof name === 'string' && name.startsWith(CONTEXT7_MCP_TOOL_PREFIX)
    && (CONTEXT7_MCP_TOOLS as readonly string[]).includes(name.slice(CONTEXT7_MCP_TOOL_PREFIX.length));
}

// ---------------------------------------------------------------------------
// Live tool listing — verifies the def against the real server
// ---------------------------------------------------------------------------

export interface Context7McpListResult {
  /** Tool names the spawned server actually listed (bare, unprefixed). */
  tools: string[];
  /** Set when the server could not be listed at all (spawn/list error). */
  error?: string;
}

/**
 * Spawn the installed Context7 server over stdio and list its tools.
 * Used by the repo test to prove the def's tool list matches reality.
 * The listing itself needs no network and no API key. Never throws:
 * a missing entry point or a spawn/list failure returns
 * { tools: [], error } — a dead coding server must never break a turn
 * or boot; the caller treats an error result as "server down, proceed
 * without it". The caller owns the timeout (default 60s) so a hung
 * server cannot hang the turn. No secret is ever in the error string.
 */
export async function listContext7McpTools(options?: {
  entryPoint?: string | null;
  timeoutMs?: number;
}): Promise<Context7McpListResult> {
  const entry = options?.entryPoint ?? context7McpEntryPoint();
  if (!entry || !fs.existsSync(entry)) {
    return { tools: [], error: `Context7 MCP entry point is missing: ${entry ?? '(unresolved)'}` };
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
    const client = new Client({ name: 'mcp-context7-list', version: '1.0.0' }, { capabilities: {} });
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Context7 MCP tools/list timed out')), timeoutMs);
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
    return { tools: [], error: `Context7 MCP list failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// ---------------------------------------------------------------------------
// Turn gating — REMOVED (audit slice 21, L6). This module used to carry
// a per-server turn gate (getContext7McpToolsForTurn) that duplicated
// the production path in server/mcp/tools.ts (getMcpTools /
// executeMcpTool) but was never called in production, so the two could
// drift silently. Turn scoping lives in tools.ts only now.
// ---------------------------------------------------------------------------
