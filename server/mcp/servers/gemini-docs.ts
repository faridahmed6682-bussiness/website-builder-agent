// Gemini API Docs MCP server definition — the one HTTP-transport def.
//
// Upstream: the public Gemini API documentation MCP server at
// https://gemini-api-docs-mcp.dev (Streamable HTTP, no API key, free).
// Verified live 2026-12-15 by connecting with the installed
// @modelcontextprotocol/sdk StreamableHTTPClientTransport and calling
// tools/list + gemini_search_docs: exactly two tools, both read-only
// documentation lookups —
//   gemini_search_docs  search current Gemini API/SDK docs
//   gemini_get_doc      fetch one doc chunk by chunk_id from search
// No write tool exists upstream today; if one ever appears it is NOT
// registerable/callable until it is added to knownTools.ts after an
// audit (the allowlist, not this comment, is the enforcement).
//
// Why HTTP is allowed here (and only here): the stdio-only rule (H4)
// existed because the only hosted option then was GitHub's remote
// server, which needs OAuth the site cannot do. This endpoint is
// keyless and read-only, the URL is baked into this def (never user /
// model / config supplied), and client.ts refuses to start ANY http
// def that is not read-only + requiresAuth 'none' + non-owner-only +
// env-free, or whose URL is not plain https without embedded
// credentials. No credential can ride this transport; the only data
// that leaves is the model's own docs query. Redirects are not
// followed across origins (SDK same-origin policy + redirect:'error'
// on message POSTs — see client.ts buildTransport).
//
// SCOPING — read-only, ownerOnly: false, defaultEnabled: true: the
// same keyless pattern as Context7. Any SIGNED-IN user gets the
// tools; a signed-out visitor gets zero MCP tools (tools.ts gates
// this). The owner can turn it off in Keys → MCP Servers or with
// MCP_GEMINI_DOCS_ENABLED=0.
//
// FAILURE ISOLATION — an unreachable endpoint must never break a turn
// or boot: the client proceeds without the tools (same contract as
// every other server).
import type { McpHttpServerDef } from '../types.ts';

/** Fixed upstream endpoint. Changing this string is a code-reviewed
 * allow-list change, exactly like changing a stdio packageName. */
export const GEMINI_DOCS_MCP_URL = 'https://gemini-api-docs-mcp.dev';

export const geminiDocsDef: McpHttpServerDef = {
  id: 'gemini-docs',
  name: 'Gemini API Docs',
  description:
    'Official Gemini API documentation search — search the current Gemini API/SDK docs, then fetch a doc chunk. Read-only; no API key needed.',
  transport: 'http',
  url: GEMINI_DOCS_MCP_URL,
  env: [],
  readOnly: true,
  requiresAuth: 'none',
  defaultEnabled: true,
  ownerOnly: false,
};

/** Tools verified live 2026-12-15 (Streamable HTTP tools/list against
 * https://gemini-api-docs-mcp.dev): exactly these two, both
 * read-only. Mirrored in server/mcp/knownTools.ts (the allowlist the
 * call gate enforces); test-mcp-gemini-docs.ts pins the two lists
 * together. */
export const GEMINI_DOCS_MCP_TOOLS: readonly string[] = Object.freeze([
  'gemini_search_docs',
  'gemini_get_doc',
]);

/** Prefix the MCP client registers Gemini Docs tools under. */
export const GEMINI_DOCS_MCP_TOOL_PREFIX = 'mcp_gemini_docs_';

/** True when a client-facing tool name belongs to this server. */
export function isGeminiDocsMcpTool(name: string): boolean {
  return typeof name === 'string' && name.startsWith(GEMINI_DOCS_MCP_TOOL_PREFIX)
    && (GEMINI_DOCS_MCP_TOOLS as readonly string[]).includes(name.slice(GEMINI_DOCS_MCP_TOOL_PREFIX.length));
}
