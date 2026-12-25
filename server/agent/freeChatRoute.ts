// POST /api/free/chat/completions — OpenAI-compatible free-lane
// completions for the app (2026-12-15), plus GET /api/free/models
// (same auth; 'free:auto' + 'free:<laneId>' ids, no keys).
//
// Auth (either credential, owner allowed):
// - x-nexus-pairing header (or the pairing cookie) naming a
//   REGISTERED, non-revoked pairing — an invented 32-hex id is
//   not a credential and gets 401. With no Bearer presented, the
//   pairing slot's stored Google identity counts too: a slot
//   admin is privileged exactly like a Bearer admin (ownKeyGate
//   parity), and the slot uid scopes caps admission;
// - Firebase ID token as Authorization: Bearer, verified
//   server-side, and authoritative when presented. A
//   presented-but-invalid Bearer never falls back to a pairing
//   slot identity (B01-L8 parity); the recorded owner pairing
//   alone may continue past a stale token, exactly like
//   ownKeyGateVerdict in server.ts.
// No credential / bad credential => 401 OpenAI-shaped error.
//
// Admission: owner/admin bypass free-tier caps; Auto walks clean
// lanes only, an explicit free:<lane> pin is consent for that
// lane and it leads (owner priority is still noted so free builds
// are not admitted beside them). A served train lane is disclosed with
// X-Free-Train-On-Prompts: true (caution: X-Free-Caution-Lane);
// a preferred train/caution lane is never steered ahead of clean
// lanes without consent (freeProviders lane order).
// everyone else goes through admitFreeTurn (concurrency 1 +
// owner priority, no turn limit) and holds the slot for the whole
// completion, stream included. Lane kill switches / breakers /
// pacing live in freeProviders.ts (freeProviderChatCompletion).
// Lane keys are server env only. Responses are scrubbed in the
// core for the exact key in raw/common encoded spellings,
// delta-split included (scope at scrubLaneKeyLiteral in
// freeProviders.ts; arbitrary transforms are not claimed); the
// SSE relay here adds the generic key-material scrub per line.
import type {
  Express, NextFunction, Request, RequestHandler, Response as ExpressResponse,
} from 'express';
import { throttleIpKey } from './auditPass1Guards.ts';
import {
  FreeChatCompletionError,
  freeProviderChatCompletion,
  listFreeChatModels,
  type FreeChatCompletionInput,
  type FreeChatCompletionResult,
  type FreeChatModelEntry,
} from './freeProviders.ts';
import { isPlainRecord as isRecord } from './guards.ts';
import { scrubKeyMaterial } from './keyScrub.ts';
import type { FreeAdmission, FreeTurnIdentity } from './freeTierCaps.ts';

export interface FreeChatRouteDeps {
  resolvePairingId: (req: Request) => string | null;
  isPairingRegistered: (pairingId: string | null | undefined) => boolean;
  isPairingRevoked: (pairingId: string | null | undefined) => boolean;
  isOwnerPairing: (pairingId: string | null | undefined) => boolean;
  ensurePairingRegistryReady: () => Promise<boolean>;
  verifyFirebaseIdToken: (token: string) => Promise<{
    uid: string; email: string; email_verified: boolean;
  }>;
  roleForEmail: (email: string, emailVerified: boolean) => 'admin' | 'user';
  /** Stored Google identity for a pairing slot (no Bearer
   * presented): a slot admin is privileged like a Bearer admin.
   * Optional for tests; absent = pairing-only identity. */
  resolvePairingIdentity?: (
    pairingId: string,
  ) => Promise<{ uid: string; isAdmin: boolean } | null>;
  freeTierEnabled: () => boolean;
  ensureFreeTierCapsReady: () => Promise<boolean>;
  admitFreeTurn: (input: FreeTurnIdentity) => FreeAdmission;
  releaseFreeSlot: (slotId: string | null | undefined) => boolean;
  touchFreeSlot: (slotId: string | null | undefined) => void;
  noteOwnerTurnStart: () => void;
  noteOwnerTurnEnd: () => void;
  recordUsageTokens: (input: FreeTurnIdentity & { tokens: number }) => void;
  chatCompletion?: (
    input: FreeChatCompletionInput,
    opts: { signal?: AbortSignal },
  ) => Promise<FreeChatCompletionResult>;
  listModels?: (privileged: boolean) => FreeChatModelEntry[];
}

/** Validator caps are BYTE caps (serialized JSON, UTF-8): the
 * scoped express parser for this route (server.ts) must carry
 * messages + tools + bounded overhead, so its limit is this
 * constant — 1.8 MB + 512 KB + overhead < 3 MiB — instead of the
 * 2 MB global parser, which rejected validator-legal bodies. */
export const FREE_CHAT_MESSAGES_MAX_BYTES = 1_800_000;
export const FREE_CHAT_TOOLS_MAX_BYTES = 512_000;
export const FREE_CHAT_MAX_BODY_BYTES = 3 * 1024 * 1024;

function serializedSize(v: unknown): number {
  try {
    const text = JSON.stringify(v);
    return text === undefined ? 0 : Buffer.byteLength(text, 'utf8');
  } catch { return Number.POSITIVE_INFINITY; }
}

export type FreeChatValidation =
  | { ok: true; input: FreeChatCompletionInput }
  | { ok: false; status: number; message: string; param: string };

const MESSAGE_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool', 'function']);

/** Pure request validation/normalisation (exported for tests).
 * Allowlist only: unknown fields are dropped, never forwarded —
 * a caller cannot smuggle provider-specific params (or a model
 * id) past the registry. */
export function validateFreeChatRequest(body: unknown): FreeChatValidation {
  const bad = (message: string, param: string, status = 400): FreeChatValidation => (
    { ok: false, status, message, param }
  );
  if (!isRecord(body)) return bad('Request body must be a JSON object.', 'body');
  if (body.model !== undefined
    && (typeof body.model !== 'string' || !body.model.trim() || body.model.length > 64)) {
    return bad('Model must be "free:auto" or "free:<laneId>".', 'model');
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 500) {
    return bad('Messages must be a non-empty array (max 500).', 'messages');
  }
  for (const message of body.messages) {
    if (!isRecord(message) || typeof message.role !== 'string' || !MESSAGE_ROLES.has(message.role)) {
      return bad('Each message needs a valid role (system/developer/user/assistant/tool).', 'messages');
    }
    const content = message.content;
    if (content !== undefined && content !== null
      && typeof content !== 'string' && !Array.isArray(content)) {
      return bad('Message content must be a string or an array of parts.', 'messages');
    }
    if (message.tool_calls !== undefined
      && (!Array.isArray(message.tool_calls) || message.tool_calls.length > 64)) {
      return bad('Message tool_calls must be an array (max 64).', 'messages');
    }
    if (message.tool_call_id !== undefined
      && (typeof message.tool_call_id !== 'string' || message.tool_call_id.length > 256)) {
      return bad('Message tool_call_id must be a short string.', 'messages');
    }
  }
  if (serializedSize(body.messages) > FREE_CHAT_MESSAGES_MAX_BYTES) {
    return bad('Messages payload too large.', 'messages', 413);
  }
  let tools: unknown[] | undefined;
  const toolNames = new Set<string>();
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length > 128) {
      return bad('Tools must be an array (max 128).', 'tools');
    }
    for (const tool of body.tools) {
      if (!isRecord(tool)) return bad('Each tool must be an object.', 'tools');
      if (tool.type !== undefined && tool.type !== 'function') {
        return bad('Only function tools are supported.', 'tools');
      }
      const fn = isRecord(tool.function) ? tool.function : null;
      if (!fn || typeof fn.name !== 'string' || !fn.name.trim() || fn.name.length > 128) {
        return bad('Each tool needs function.name.', 'tools');
      }
      if (fn.description !== undefined
        && (typeof fn.description !== 'string' || fn.description.length > 8192)) {
        return bad('Tool description too large.', 'tools');
      }
      if (fn.parameters !== undefined && !isRecord(fn.parameters)) {
        return bad('Tool function.parameters must be an object.', 'tools');
      }
      toolNames.add(fn.name);
    }
    if (serializedSize(body.tools) > FREE_CHAT_TOOLS_MAX_BYTES) return bad('Tools payload too large.', 'tools', 413);
    if (body.tools.length > 0) tools = body.tools;
  }
  let toolChoice: unknown;
  if (body.tool_choice !== undefined) {
    const tc = body.tool_choice;
    if (tc === 'auto' || tc === 'none' || tc === 'required') {
      toolChoice = tc;
    } else if (isRecord(tc) && tc.type === 'function' && isRecord(tc.function)
      && typeof tc.function.name === 'string' && tc.function.name.length <= 128) {
      toolChoice = tc;
      if (tools && !toolNames.has(tc.function.name)) {
        return bad('tool_choice names a tool that is not in tools.', 'tool_choice');
      }
    } else {
      return bad('tool_choice must be auto/none/required or a function choice.', 'tool_choice');
    }
    if (!tools && toolChoice !== 'none' && toolChoice !== 'auto') {
      return bad('tool_choice requires tools.', 'tool_choice');
    }
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    return bad('stream must be a boolean.', 'stream');
  }
  const maxTokensRaw = body.max_tokens ?? body.max_completion_tokens;
  if (maxTokensRaw !== undefined
    && (!Number.isInteger(maxTokensRaw) || (maxTokensRaw as number) <= 0
      || (maxTokensRaw as number) > 128_000)) {
    return bad('max_tokens must be an integer between 1 and 128000.', 'max_tokens');
  }
  if (body.temperature !== undefined
    && (typeof body.temperature !== 'number' || !Number.isFinite(body.temperature)
      || body.temperature < 0 || body.temperature > 2)) {
    return bad('temperature must be between 0 and 2.', 'temperature');
  }
  if (body.top_p !== undefined
    && (typeof body.top_p !== 'number' || !Number.isFinite(body.top_p)
      || body.top_p < 0 || body.top_p > 1)) {
    return bad('top_p must be between 0 and 1.', 'top_p');
  }
  if (body.parallel_tool_calls !== undefined && typeof body.parallel_tool_calls !== 'boolean') {
    return bad('parallel_tool_calls must be a boolean.', 'parallel_tool_calls');
  }
  if (body.reasoning_effort !== undefined
    && !['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(String(body.reasoning_effort))) {
    return bad('reasoning_effort is not a recognised value.', 'reasoning_effort');
  }
  let streamOptions: { include_usage?: boolean } | undefined;
  if (body.stream_options !== undefined) {
    if (!isRecord(body.stream_options)
      || (body.stream_options.include_usage !== undefined
        && typeof body.stream_options.include_usage !== 'boolean')) {
      return bad('stream_options.include_usage must be a boolean.', 'stream_options');
    }
    streamOptions = { include_usage: body.stream_options.include_usage === true };
  }
  return {
    ok: true,
    input: {
      requestedModel: typeof body.model === 'string' ? body.model.trim() : undefined,
      messages: body.messages,
      ...(tools ? { tools } : {}),
      ...(toolChoice !== undefined ? { toolChoice } : {}),
      ...(body.parallel_tool_calls !== undefined
        ? { parallelToolCalls: body.parallel_tool_calls as boolean } : {}),
      stream: body.stream === true,
      ...(maxTokensRaw !== undefined ? { maxTokens: maxTokensRaw as number } : {}),
      ...(body.temperature !== undefined ? { temperature: body.temperature as number } : {}),
      ...(body.top_p !== undefined ? { topP: body.top_p as number } : {}),
      ...(body.reasoning_effort !== undefined
        ? { reasoningEffort: String(body.reasoning_effort) } : {}),
      ...(streamOptions ? { streamOptions } : {}),
    },
  };
}

function sendError(
  res: ExpressResponse,
  status: number,
  message: string,
  code: string,
  type: string,
  extra?: { param?: string; retryAfterSeconds?: number },
): void {
  if (res.headersSent || res.writableEnded) return;
  if (extra?.retryAfterSeconds !== undefined) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(extra.retryAfterSeconds))));
  }
  res.status(status).json({
    error: {
      message: scrubKeyMaterial(message).slice(0, 500),
      type,
      code,
      ...(extra?.param ? { param: extra.param } : {}),
      ...(extra?.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: Math.max(1, Math.ceil(extra.retryAfterSeconds)) } : {}),
    },
  });
}

/** Parse-phase concurrency bound for the scoped 3 MiB parser.
 * The apiGuard chat bucket bounds rate, not concurrency: many
 * slow, unauthenticated 3 MiB bodies could otherwise be buffered
 * and parsed at once (auth/admission run after parsing) against
 * the 512 MB service. Env override
 * FREE_CHAT_PARSE_MAX_CONCURRENT, clamped 2..8 (one slot is
 * owner-reserved, so 1 would lock visitors out entirely). */
export function freeChatParseMaxConcurrent(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = Number(env.FREE_CHAT_PARSE_MAX_CONCURRENT);
  if (!Number.isFinite(raw) || raw <= 0) return 4;
  return Math.min(8, Math.max(2, Math.floor(raw)));
}

export interface FreeChatBodyParserOptions {
  /** Recorded-owner check (pre-auth, pairing-based): owners get
   * the reserved slot and skip the per-IP cap. */
  isOwner?: (req: Request) => boolean;
  env?: Record<string, string | undefined>;
  maxConcurrent?: number;
}

/** Wrap the scoped JSON parser with the parse-phase bound: at
 * most maxConcurrent bodies parse at once, non-owners at most
 * maxConcurrent-1 total and 1 per IP (/64-aggregated). The slot
 * releases the moment parsing settles (done, error, skip, or
 * client close) — never held through auth, admission, or a long
 * SSE stream, unlike largeBodyGuard's finish-held slot. */
export function createFreeChatBodyParser(
  parser: RequestHandler,
  opts: FreeChatBodyParserOptions = {},
): RequestHandler {
  const maxConcurrent = opts.maxConcurrent !== undefined
    && Number.isFinite(opts.maxConcurrent)
    ? Math.min(8, Math.max(2, Math.floor(opts.maxConcurrent)))
    : freeChatParseMaxConcurrent(opts.env ?? process.env);
  let inFlight = 0;
  let nonOwnerInFlight = 0;
  const byIp = new Map<string, number>();
  return (req: Request, res: ExpressResponse, next: NextFunction): void => {
    let owner = false;
    try { owner = opts.isOwner?.(req) === true; } catch { owner = false; }
    const ipKey = throttleIpKey(req.ip || 'unknown');
    const overTotal = inFlight >= maxConcurrent;
    const overNonOwner = !owner && nonOwnerInFlight >= maxConcurrent - 1;
    const overIp = !owner && (byIp.get(ipKey) ?? 0) >= 1;
    if (overTotal || overNonOwner || overIp) {
      sendError(
        res, 503,
        'Server busy receiving requests — please retry shortly.',
        'FREE_TIER_BUSY', 'server_error', { retryAfterSeconds: 5 },
      );
      return;
    }
    inFlight += 1;
    if (!owner) {
      nonOwnerInFlight += 1;
      byIp.set(ipKey, (byIp.get(ipKey) ?? 0) + 1);
    }
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      inFlight -= 1;
      if (!owner) {
        nonOwnerInFlight -= 1;
        const n = (byIp.get(ipKey) ?? 1) - 1;
        if (n <= 0) byIp.delete(ipKey); else byIp.set(ipKey, n);
      }
    };
    // Client vanished mid-parse: free the slot even if the
    // parser callback never fires (release is idempotent, so a
    // late callback cannot double-free).
    if (typeof res.once === 'function') res.once('close', release);
    if (typeof req.once === 'function') req.once('close', release);
    try {
      parser(req, res, (err?: unknown) => {
        release();
        next(err as Error | undefined);
      });
    } catch (err) {
      release();
      next(err as Error);
    }
  };
}

const FREE_CHAT_STREAM_CAP_BYTES = 8 * 1024 * 1024;
const FREE_CHAT_STREAM_STALL_MS = 60_000;

/** Relay an upstream SSE body line-buffered + scrubbed, with
 * backpressure, a stall bound and a total byte cap. Returns the
 * settle outcome for the lane breaker. */
async function relayFreeChatStream(
  upstream: Response,
  res: ExpressResponse,
  signal: AbortSignal,
): Promise<'success' | 'failure' | 'cancelled'> {
  const reader = upstream.body?.getReader();
  if (!reader) return 'failure';
  const decoder = new TextDecoder();
  let pending = '';
  let totalBytes = 0;
  let sawData = false;
  let sawError = false;
  const writeLine = async (line: string): Promise<boolean> => {
    if (res.destroyed || res.writableEnded) return false;
    if (line.startsWith('data:')) {
      sawData = true;
      if (/"error"\s*:/.test(line) && !line.includes('"choices"')) sawError = true;
    }
    if (!res.write(`${scrubKeyMaterial(line)}\n`)) {
      const outcome = await new Promise<'drained' | 'closed' | 'timeout'>((resolve) => {
        const timer = setTimeout(() => { cleanup(); resolve('timeout'); }, FREE_CHAT_STREAM_STALL_MS);
        timer.unref();
        const cleanup = (): void => {
          clearTimeout(timer);
          res.off('drain', onDrain);
          res.off('close', onClose);
        };
        const onDrain = (): void => { cleanup(); resolve('drained'); };
        const onClose = (): void => { cleanup(); resolve('closed'); };
        res.once('drain', onDrain);
        res.once('close', onClose);
      });
      if (outcome !== 'drained') return false;
    }
    return true;
  };
  try {
    for (;;) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        return 'cancelled';
      }
      let timer: NodeJS.Timeout | undefined;
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => { reject(new Error('upstream stream stalled')); },
              FREE_CHAT_STREAM_STALL_MS,
            );
            timer.unref();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (chunk.done) break;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > FREE_CHAT_STREAM_CAP_BYTES) {
        await reader.cancel().catch(() => {});
        return 'failure';
      }
      pending += decoder.decode(chunk.value, { stream: true });
      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        const line = pending.slice(0, newline).replace(/\r$/, '');
        pending = pending.slice(newline + 1);
        if (line.length > 1024 * 1024) {
          await reader.cancel().catch(() => {});
          return 'failure';
        }
        if (!(await writeLine(line))) {
          await reader.cancel().catch(() => {});
          return signal.aborted || res.destroyed ? 'cancelled' : 'failure';
        }
        newline = pending.indexOf('\n');
      }
      if (pending.length > 1024 * 1024) {
        await reader.cancel().catch(() => {});
        return 'failure';
      }
    }
    pending += decoder.decode();
    if (pending.trim()) {
      if (!(await writeLine(pending.replace(/\r$/, '')))) return 'cancelled';
    }
    return sawData && !sawError ? 'success' : 'failure';
  } catch {
    await reader.cancel().catch(() => {});
    if (signal.aborted) return 'cancelled';
    // Headers are already sent: close the stream with an SSE
    // error event instead of hanging the client.
    try {
      if (!res.destroyed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({
          error: { message: 'Upstream free lane stream failed — please retry.', type: 'server_error', code: 'upstream_error' },
        })}\n\n`);
      }
    } catch { /* client already gone */ }
    return 'failure';
  }
}

interface FreeChatAuth {
  pairingId: string | null;
  pairingValid: boolean;
  isOwner: boolean;
  uid: string | null;
  isAdmin: boolean;
  privileged: boolean;
}

export function registerFreeChatRoute(app: Express, deps: FreeChatRouteDeps): void {
  const chatCompletion = deps.chatCompletion
    ?? ((input, opts) => freeProviderChatCompletion(input, opts));
  const listModels = deps.listModels
    ?? ((privileged: boolean) => listFreeChatModels(
      process.env, Date.now(), { privileged },
    ));
  /** Shared auth for completions + models: identical credential
   * rules on both. Sends the 401 itself and returns null. */
  const authenticate = async (
    req: Request,
    res: ExpressResponse,
  ): Promise<FreeChatAuth | null> => {
    await deps.ensurePairingRegistryReady().catch(() => false);
    const pairingId = deps.resolvePairingId(req);
    const pairingValid = pairingId !== null
      && deps.isPairingRegistered(pairingId)
      && !deps.isPairingRevoked(pairingId);
    const isOwner = pairingValid && deps.isOwnerPairing(pairingId);
    let uid: string | null = null;
    let isAdmin = false;
    const authHeader = req.headers.authorization;
    const bearer = typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim() : '';
    if (bearer && !bearer.startsWith('ext_')) {
      try {
        const profile = await deps.verifyFirebaseIdToken(bearer);
        uid = profile.uid;
        isAdmin = deps.roleForEmail(profile.email, profile.email_verified) === 'admin';
      } catch {
        // Invalid Bearer: no pairing-slot fallback (B01-L8). The
        // recorded owner pairing is an independent credential
        // and may continue past a stale token (server.ts parity).
        if (!isOwner) {
          sendError(res, 401, 'Invalid or expired Firebase token.', 'unauthorized', 'invalid_request_error');
          return null;
        }
      }
    } else if (pairingValid && pairingId && deps.resolvePairingIdentity) {
      // No Bearer: the pairing slot's stored Google identity
      // counts (ownKeyGate parity) — a slot admin is privileged
      // and the slot uid scopes admission, instead of the admin
      // being capped and walked onto train/caution lanes. A
      // presented Bearer (valid or not) never reaches here, so
      // it stays authoritative and B01-L8 holds. An unreadable
      // slot fails closed on privilege only: the registered
      // pairing remains a visitor credential.
      try {
        const identity = await deps.resolvePairingIdentity(pairingId);
        if (identity) {
          uid = identity.uid;
          isAdmin = identity.isAdmin;
        }
      } catch { /* non-privileged visitor; see above */ }
    }
    if (!pairingValid && !uid) {
      sendError(
        res, 401,
        'Authentication required — present a registered x-nexus-pairing header or a Firebase ID token in the Authorization header.',
        'unauthorized', 'invalid_request_error',
      );
      return null;
    }
    return {
      pairingId, pairingValid, isOwner, uid, isAdmin,
      privileged: isOwner || isAdmin,
    };
  };
  app.get('/api/free/models', (req, res) => {
    void (async () => {
      res.setHeader('Cache-Control', 'no-store');
      const auth = await authenticate(req, res);
      if (!auth) return;
      if (!deps.freeTierEnabled()) {
        sendError(
          res, 503,
          'Free service is currently switched off.',
          'FREE_TIER_DISABLED', 'server_error', { retryAfterSeconds: 300 },
        );
        return;
      }
      // Read-only list: no caps slot. Privileged callers see the
      // clean lanes they can actually walk; train/caution flags
      // let the app disclose before a visitor prefers one.
      const data = listModels(auth.privileged);
      if (data.length === 0) {
        // Zero walkable lanes for this caller (morph-only, or
        // train-only for a privileged caller): honest 503, never
        // a 200 list promising a free:auto that cannot serve.
        sendError(
          res, 503,
          'No free lanes are currently available.',
          'FREE_TIER_UNAVAILABLE', 'server_error', { retryAfterSeconds: 300 },
        );
        return;
      }
      res.status(200).json({ object: 'list', data });
    })().catch(() => {
      try {
        sendError(res, 500, 'Internal error.', 'internal_error', 'server_error');
      } catch { /* socket already gone */ }
    });
  });
  app.post('/api/free/chat/completions', (req, res) => {
    void (async () => {
      res.setHeader('Cache-Control', 'no-store');
      const auth = await authenticate(req, res);
      if (!auth) return;
      const { pairingId, pairingValid, uid } = auth;
      // --- validation -------------------------------------------------
      const validation = validateFreeChatRequest(req.body ?? {});
      if (!validation.ok) {
        sendError(res, validation.status, validation.message, 'invalid_request', 'invalid_request_error', {
          param: validation.param,
        });
        return;
      }
      const input: FreeChatCompletionInput = {
        ...validation.input,
        privileged: auth.privileged,
      };
      // --- admission --------------------------------------------------
      if (!deps.freeTierEnabled()) {
        sendError(
          res, 503,
          'Free service is currently switched off.',
          'FREE_TIER_DISABLED', 'server_error', { retryAfterSeconds: 300 },
        );
        return;
      }
      const privileged = auth.privileged;
      let slotId: string | null = null;
      let ownerTracked = false;
      const identity: FreeTurnIdentity = {
        pairingId: pairingValid ? pairingId : null,
        ip: req.ip ?? null,
        uid,
        isBuild: Boolean(input.tools && input.tools.length > 0 && input.toolChoice !== 'none'),
      };
      if (privileged) {
        deps.noteOwnerTurnStart();
        ownerTracked = true;
      } else {
        if (!(await deps.ensureFreeTierCapsReady().catch(() => false))) {
          sendError(
            res, 503, 'Free service is temporarily unavailable — please retry shortly.',
            'FREE_TIER_UPSTREAM_DOWN', 'server_error', { retryAfterSeconds: 120 },
          );
          return;
        }
        const admission = deps.admitFreeTurn(identity);
        if (!admission.ok) {
          const status = admission.code === 'FREE_TIER_DISABLED'
            || admission.code === 'FREE_TIER_UPSTREAM_DOWN' ? 503 : 429;
          sendError(
            res, status,
            admission.messageEn || 'Free service is busy — please retry shortly.',
            admission.code || 'FREE_TIER_BUSY',
            status === 429 ? 'rate_limit_error' : 'server_error',
            { retryAfterSeconds: admission.retryAfterSeconds ?? 60 },
          );
          return;
        }
        slotId = admission.slotId ?? null;
      }
      const heartbeat = slotId
        ? setInterval(() => { deps.touchFreeSlot(slotId); }, 60_000) : null;
      heartbeat?.unref();
      const abort = new AbortController();
      const onClose = (): void => { if (!res.writableEnded) abort.abort(); };
      res.once('close', onClose);
      try {
        const result = await chatCompletion(input, { signal: abort.signal });
        res.setHeader('X-Free-Lane', result.providerId);
        res.setHeader('X-Free-Model', scrubKeyMaterial(result.model).slice(0, 200));
        if (result.trainOnPrompts) res.setHeader('X-Free-Train-On-Prompts', 'true');
        if (result.cautionLane) res.setHeader('X-Free-Caution-Lane', 'true');
        if (result.kind === 'json') {
          if (result.usageTokens !== undefined && !privileged) {
            try { deps.recordUsageTokens({ ...identity, tokens: result.usageTokens }); } catch { /* metrics only */ }
          }
          if (!res.destroyed && !res.writableEnded) res.status(200).json(result.body);
          return;
        }
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();
        const outcome = await relayFreeChatStream(result.response, res, abort.signal);
        result.settle(outcome);
        if (!res.destroyed && !res.writableEnded) res.end();
      } catch (err) {
        if (abort.signal.aborted || res.destroyed) return;
        if (err instanceof FreeChatCompletionError) {
          const type = err.status === 400 ? 'invalid_request_error'
            : err.status === 429 ? 'rate_limit_error' : 'server_error';
          sendError(res, err.status, err.message, err.code, type, {
            ...(err.code === 'invalid_model' ? { param: 'model' } : {}),
            ...(err.retryAfterSeconds !== undefined
              ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
          });
          return;
        }
        sendError(
          res, 502, 'Free lanes could not complete this request — please retry shortly.',
          'upstream_error', 'server_error',
        );
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        res.off('close', onClose);
        if (slotId) deps.releaseFreeSlot(slotId);
        if (ownerTracked) deps.noteOwnerTurnEnd();
      }
    })().catch(() => {
      // Last-resort guard: never hang or leak internals.
      try {
        sendError(res, 500, 'Internal error.', 'internal_error', 'server_error');
      } catch { /* socket already gone */ }
    });
  });
}
