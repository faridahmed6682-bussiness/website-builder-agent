// MCP tools bridge (S3) — HTTP surface over the MCP tool registry
// for the Android app, which cannot run the agent loops in-process.
//
// Mounted from server.ts beside registerMcpConfigRoutes:
// registerMcpBridgeRoutes(app).
//
//   POST /api/mcp/tools/list  { userMessage? }        -> { tools }
//   POST /api/mcp/tools/call  { name, args, userMessage }
//                                                     -> { content }
//                                                        | { error }
//
// Identity is reused from configRoutes.actingIdentityDetailed —
// the ONE reconciliation of pairing-slot identity and a presented
// Bearer. A presented Bearer that does not verify, or verifies as
// a different uid than the slot, is 401 on BOTH routes (including
// the no-pairing and slot-read-throws branches, L1). Plain
// signed-out (no identity, no rejected Bearer) lists as
// 200 { tools: [] } — the app renders an empty tool set, not an
// error — but a call is 401. The ctx carries the VERIFIED
// isOwner + pairingBoundToUid (F3 M1): an owner Bearer over an
// empty non-owner pairing sees every server, a non-owner Bearer
// over an empty owner pairing sees only the read-only servers,
// and an unbound turn's github credentialPairingId is null so the
// slot's GitHub credential can never resolve for another uid.
//
// Caps (413): userMessage 32768 chars, name 256 chars, args JSON
// 65536 chars. Responses are no-store. The routes sit in the
// apiGuard 'heavy' family (/api/mcp/tools/ in auditPass1Guards).
import type { Express, Request, Response } from 'express';
import type { FunctionDeclaration } from '@google/genai';
import {
  routeErrorMessage as errorMessage,
  routeErrorStatus as errorStatus,
  scrubDeep,
  scrubKeyMaterial,
} from '../agent/keyScrub.ts';
import { actingIdentityDetailed } from './configRoutes.ts';
import { executeMcpTool, getMcpTools, type McpTurnContext } from './tools.ts';

export const MCP_BRIDGE_MAX_USER_MESSAGE_CHARS = 32768;
export const MCP_BRIDGE_MAX_NAME_CHARS = 256;
export const MCP_BRIDGE_MAX_ARGS_JSON_CHARS = 65536;

/** Test seams. Production passes no deps (real registry calls). */
export interface McpBridgeDeps {
  getTools?: typeof getMcpTools;
  executeTool?: typeof executeMcpTool;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type ParsedBody =
  | { ok: true; body: Record<string, unknown>; userMessage: string | null }
  | { ok: false; status: number; error: string };

/** Shared body + userMessage validation for both routes. */
function parseBridgeBody(req: Request): ParsedBody {
  const raw: unknown = req.body ?? {};
  if (!isRecord(raw)) return { ok: false, status: 400, error: 'Expected a JSON object.' };
  const userMessage = raw.userMessage;
  if (userMessage !== undefined && userMessage !== null && typeof userMessage !== 'string') {
    return { ok: false, status: 400, error: 'userMessage must be a string.' };
  }
  if (typeof userMessage === 'string' && userMessage.length > MCP_BRIDGE_MAX_USER_MESSAGE_CHARS) {
    return {
      ok: false,
      status: 413,
      error: `userMessage is too large (${userMessage.length} chars, max ${MCP_BRIDGE_MAX_USER_MESSAGE_CHARS}).`,
    };
  }
  return { ok: true, body: raw, userMessage: typeof userMessage === 'string' ? userMessage : null };
}

/** L3: scrub key material out of a listed declaration's
 * description and schemas before it leaves the server — an
 * upstream server's tool text/schema must not echo a configured
 * secret to the app. The name is registry-built, left as-is. */
function scrubDeclaration(decl: FunctionDeclaration): Record<string, unknown> {
  return {
    name: decl.name,
    ...(decl.description ? { description: scrubKeyMaterial(decl.description) } : {}),
    parametersJsonSchema: scrubDeep(decl.parametersJsonSchema ?? { type: 'object', properties: {} }),
    ...(decl.responseJsonSchema ? { responseJsonSchema: scrubDeep(decl.responseJsonSchema) } : {}),
  };
}

export function registerMcpBridgeRoutes(app: Express, deps: McpBridgeDeps = {}): void {
  const getTools = deps.getTools ?? getMcpTools;
  const executeTool = deps.executeTool ?? executeMcpTool;

  app.post('/api/mcp/tools/list', (req: Request, res: Response) => {
    void (async () => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const parsed = parseBridgeBody(req);
        if (!parsed.ok) return res.status(parsed.status).json({ error: parsed.error });
        const detailed = await actingIdentityDetailed(req);
        if (detailed.bearerRejected) {
          return res.status(401).json({ error: 'Sign-in could not be verified — sign in with Google again.' });
        }
        if (!detailed.identity) return res.json({ tools: [] });
        const ctx: McpTurnContext = {
          googleSub: detailed.identity.uid,
          pairingId: detailed.pairingId,
          userMessage: parsed.userMessage,
          isOwner: detailed.identity.isOwner,
          pairingBoundToUid: detailed.pairingBoundToUid,
          credentialPairingId: detailed.pairingBoundToUid ? detailed.pairingId : null,
        };
        const tools = await getTools(ctx);
        return res.json({ tools: tools.map(scrubDeclaration) });
      } catch (err) {
        return res.status(errorStatus(err)).json({ error: errorMessage(err) });
      }
    })();
  });

  app.post('/api/mcp/tools/call', (req: Request, res: Response) => {
    void (async () => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const parsed = parseBridgeBody(req);
        if (!parsed.ok) return res.status(parsed.status).json({ error: parsed.error });
        const name = parsed.body.name;
        if (typeof name !== 'string' || !name) {
          return res.status(400).json({ error: 'name must be a non-empty string.' });
        }
        if (name.length > MCP_BRIDGE_MAX_NAME_CHARS) {
          return res.status(413).json({
            error: `name is too large (${name.length} chars, max ${MCP_BRIDGE_MAX_NAME_CHARS}).`,
          });
        }
        const argsRaw = parsed.body.args;
        if (argsRaw !== undefined && argsRaw !== null && !isRecord(argsRaw)) {
          return res.status(400).json({ error: 'args must be an object.' });
        }
        const args: Record<string, unknown> = isRecord(argsRaw) ? argsRaw : {};
        let argsJson: string;
        try {
          argsJson = JSON.stringify(args);
        } catch {
          return res.status(400).json({ error: 'args are not serializable.' });
        }
        if (argsJson.length > MCP_BRIDGE_MAX_ARGS_JSON_CHARS) {
          return res.status(413).json({
            error: `args are too large (${argsJson.length} chars, max ${MCP_BRIDGE_MAX_ARGS_JSON_CHARS}).`,
          });
        }
        const detailed = await actingIdentityDetailed(req);
        if (detailed.bearerRejected || !detailed.identity) {
          return res.status(401).json({ error: 'Sign in with Google first — MCP tools need a signed-in account.' });
        }
        const ctx: McpTurnContext = {
          googleSub: detailed.identity.uid,
          pairingId: detailed.pairingId,
          userMessage: parsed.userMessage,
          isOwner: detailed.identity.isOwner,
          pairingBoundToUid: detailed.pairingBoundToUid,
          credentialPairingId: detailed.pairingBoundToUid ? detailed.pairingId : null,
        };
        const result = await executeTool(name, args, ctx);
        return res.json(result);
      } catch (err) {
        return res.status(errorStatus(err)).json({ error: errorMessage(err) });
      }
    })();
  });
}
