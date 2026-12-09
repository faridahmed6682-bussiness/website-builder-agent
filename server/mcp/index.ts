// MCP client core — public barrel. The orchestrator imports from
// here only (never from server/mcp/* internals directly).
export {
  MCP_DEFAULT_CALL_TIMEOUT_MS,
  MCP_DEFAULT_START_TIMEOUT_MS,
  MCP_FAILED_RETRY_AFTER_MS,
  MCP_IDLE_TTL_MS,
  MCP_CALL_RATE_LIMIT,
  MCP_CALL_RATE_WINDOW_MS,
  MCP_MAX_ARGS_JSON_CHARS,
  type McpServerId,
  type McpRequiresAuth,
  type McpEnvSpec,
  type McpServerDef,
  type McpCredentialContext,
  type McpSpawnCredentials,
  type McpServerStatus,
  type McpListedTool,
} from './types.ts';
export { resolveServerEntry } from './resolveEntry.ts';
export {
  readMcpConfigDoc,
  readMcpConfigDocStrict,
  readMcpCredentialsForSpawn,
  mcpServerEnabledForSpawn,
  isMcpServerEnabledForUser,
  resolveMcpCredential,
  type McpConfigDoc,
} from './config.ts';
export {
  KNOWN_SERVER_IDS,
  isKnownServerId,
  getServerDef,
  listServerDefs,
  githubDef,
  supabaseDef,
} from './registry.ts';
export {
  McpClientManager,
  getMcpManager,
  setMcpManagerForTests,
  validateListedTool,
  extractToolText,
  MCP_MAX_TOOL_TEXT_CHARS,
  type McpCallResult,
  type McpServerSnapshot,
  type McpTransportFactory,
  type McpClientManagerOptions,
} from './client.ts';
export {
  MCP_TOOL_PREFIX,
  sanitizeMcpNamePart,
  mcpToolName,
  parseMcpToolName,
  isMcpToolName,
  visibleServerDefsForTurn,
  isMcpOwnerTurn,
  mcpListedToolToDeclaration,
  getMcpTools,
  mcpToOpenAITools,
  executeMcpTool,
  getMcpStatusSnapshot,
  checkMcpCallRateLimit,
  resetMcpCallRateLimitsForTests,
  mcpRateLimitMapSizeForTests,
  type McpTurnContext,
  type McpToolsDeps,
} from './tools.ts';
