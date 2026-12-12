// Worker internal API — RAM/two-service Wave 2 S05 (worker core).
//
// Contract: ~/workspace/wba-ram-findings/DESIGN-two-service.md
//
// One repo deploys as two Render services. SERVICE_ROLE selects the
// surface this process exposes:
//   - 'all'    (default) — today's single service: full API + frontend.
//   - 'api'              — full API + frontend; verify/MCP execution is
//                          delegated to the worker over HTTP (S06/S07).
//   - 'worker'           — ONLY the internal routes below. No /api, no
//                          static/frontend, no auth endpoints, no
//                          Firebase/key-pool/catalog/MCP boot. The
//                          worker is stateless and secret-free at rest:
//                          the only secret it holds is the shared
//                          WORKER_SHARED_SECRET that authenticates the
//                          API service to it.
//
// Internal surface (worker role only; 404 in api/all role):
//   GET  /internal/health    unauthenticated, {ok:true, role:"worker"}
//   POST /internal/verify    x-worker-secret required
//   POST /internal/mcp/list  x-worker-secret required
//   POST /internal/mcp/call  x-worker-secret required
// Everything else in worker role is 404 (see createWorkerApp).
//
// S05 ships the gate, not the executors: verify/MCP handlers default to
// a 501 {error:'not-wired'} stub. S06/S07 wire the real executors via
// registerVerifyHandler / registerMcpHandler below. Validation
// (allowlists, caps, path traversal) runs HERE, before any handler, so
// a wired executor can trust the shape it receives — the worker still
// re-validates even though only the secret-authenticated API can call
// it (design invariant 6: defense in depth).
//
// Security invariants held by this module:
//   1. Secret compared in constant time (timingSafeSecretEqual),
//      length-safe: both sides are SHA-256 hashed first, so
//      crypto.timingSafeEqual always sees equal-length digests and
//      neither content nor length leaks through an early return.
//   2. Fail closed: no WORKER_SHARED_SECRET configured => every POST
//      is 401 (health still answers so the platform health check can
//      distinguish "up but unconfigured" from "down").
//   3. Auth runs BEFORE body parsing, so an unauthenticated caller
//      cannot make the worker buffer/parse a 32 MB body.
//   4. Body caps: verify ≤32 MB JSON, MCP ≤2 MB JSON (413 beyond).
//   5. No CORS headers on internal routes, ever.
//   6. Logs carry method/path/status only — never headers, bodies,
//      env credentials or args. Error text is scrubbed of the shared
//      secret and of key-shaped material before it is logged or
//      returned. The secret itself is never logged or returned.
//   7. Unknown SERVICE_ROLE values throw at boot instead of silently
//      defaulting to 'all' (a typo on the worker must not expose the
//      full API surface).

import crypto from 'node:crypto';
import express from 'express';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import { scrubKeyMaterial } from '../agent/keyScrub.ts';

export type ServiceRole = 'api' | 'worker' | 'all';

/** Resolve SERVICE_ROLE. Unset/empty => 'all' (today's behaviour,
 * Termux/localhost unchanged). Case/whitespace tolerant. Anything else
 * throws — fail closed, never guess a wider surface. */
export function resolveServiceRole(env: NodeJS.ProcessEnv = process.env): ServiceRole {
  const raw = (env.SERVICE_ROLE ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'all') return 'all';
  if (raw === 'api' || raw === 'worker') return raw;
  throw new Error(`Invalid SERVICE_ROLE "${raw}" — expected api, worker or all.`);
}

/** Verify job kinds the worker will ever run (design allowlist). */
export const VERIFY_KINDS = ['tsc', 'build', 'test', 'script'] as const;
export type VerifyKind = (typeof VERIFY_KINDS)[number];

/** MCP server ids the worker will ever spawn. Mirrors KNOWN_SERVER_IDS
 * in server/mcp/registry.ts — duplicated as literals so this module
 * does not pull the MCP server defs (and their credential hooks) into
 * the worker-core import graph. Keep the two lists in sync. */
export const MCP_SERVER_IDS = [
  'github',
  'supabase',
  'context7',
  'sequential-thinking',
  'stripe',
  'sentry',
  'search-console',
  'railway',
] as const;
export type WorkerMcpServerId = (typeof MCP_SERVER_IDS)[number];

export const VERIFY_BODY_LIMIT_BYTES = 32 * 1024 * 1024;
export const MCP_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
export const VERIFY_MAX_FILES = 2000;

/** Constant-time, length-safe secret comparison. Hashing both sides
 * first means timingSafeEqual always compares 32-byte digests: no
 * length leak, no early-exit content leak. An empty/unset expected
 * secret never matches (fail closed), and neither does an empty
 * provided value. */
export function timingSafeSecretEqual(provided: unknown, expected: string | undefined | null): boolean {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  if (typeof expected !== 'string' || expected.length === 0) return false;
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

/** Scrub text that is about to be logged or returned: remove every
 * literal occurrence of the shared secret, then any key-shaped
 * material (provider keys an executor error might echo), then cap. */
export function scrubWorkerText(text: string, secret?: string | null): string {
  let out = text || '';
  if (secret) out = out.split(secret).join('[secret-redacted]');
  out = scrubKeyMaterial(out);
  return out.length > 500 ? `${out.slice(0, 500)}…` : out;
}

// ---------------------------------------------------------------------------
// Executor handler hooks (S06 wires verify, S07 wires MCP)
// ---------------------------------------------------------------------------

export interface VerifyFileInput {
  path: string;
  contentB64: string;
}

export interface VerifyRequestBody {
  kind: VerifyKind;
  files: VerifyFileInput[];
  script?: string;
  timeoutMs?: number;
}

export interface VerifyResultBody {
  exitCode: number;
  stdoutCapped: string;
  stderrCapped: string;
  durationMs: number;
}

export type VerifyHandler = (body: VerifyRequestBody) => Promise<VerifyResultBody>;

export interface McpRequestBody {
  serverId: WorkerMcpServerId;
  /** Opaque per-user runtime key (includes uid/pairing API-side, so
   * MCP children are never shared across users). Never logged. */
  runtimeKey: string;
  /** Per-call spawn-env credentials. Used for spawn env only, never
   * persisted or logged. */
  env: Record<string, string>;
  tool?: string;
  args?: unknown;
}

export type McpOperation = 'list' | 'call';
export type McpHandler = (op: McpOperation, body: McpRequestBody) => Promise<unknown>;

let verifyHandler: VerifyHandler | null = null;
let mcpHandler: McpHandler | null = null;

/** S06 hook: install the real verify executor. Pass null to unwire
 * (routes fall back to the 501 stub). Returns the previous handler. */
export function registerVerifyHandler(handler: VerifyHandler | null): VerifyHandler | null {
  const previous = verifyHandler;
  verifyHandler = handler;
  return previous;
}

/** S07 hook: install the real MCP executor (list + call). Pass null
 * to unwire. Returns the previous handler. */
export function registerMcpHandler(handler: McpHandler | null): McpHandler | null {
  const previous = mcpHandler;
  mcpHandler = handler;
  return previous;
}

// ---------------------------------------------------------------------------
// Validation (runs before any handler; shape is trustworthy afterwards)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A verify file path must stay inside the job's tmp dir: relative,
 * no `..` segment, no absolute/drive form, no backslash or NUL tricks.
 * S06 re-checks at write time; refusing here keeps the stub honest. */
function isSafeRelativePath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > 1024) return false;
  if (p.includes('\0') || p.includes('\\')) return false;
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return false;
  return p.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

type Validation<T> = { ok: true; body: T } | { ok: false; error: string };

export function validateVerifyBody(value: unknown): Validation<VerifyRequestBody> {
  if (!isRecord(value)) return { ok: false, error: 'Body must be a JSON object.' };
  if (typeof value.kind !== 'string' || !(VERIFY_KINDS as readonly string[]).includes(value.kind)) {
    return { ok: false, error: 'Unknown verify kind.' };
  }
  if (!Array.isArray(value.files)) return { ok: false, error: 'files must be an array.' };
  if (value.files.length > VERIFY_MAX_FILES) return { ok: false, error: 'Too many files.' };
  const files: VerifyFileInput[] = [];
  for (const entry of value.files) {
    if (!isRecord(entry) || !isSafeRelativePath(entry.path) || typeof entry.contentB64 !== 'string') {
      return { ok: false, error: 'Invalid file entry.' };
    }
    files.push({ path: entry.path, contentB64: entry.contentB64 });
  }
  const body: VerifyRequestBody = { kind: value.kind as VerifyKind, files };
  if (value.script !== undefined) {
    if (typeof value.script !== 'string' || value.script.length === 0 || value.script.length > 256) {
      return { ok: false, error: 'Invalid script.' };
    }
    body.script = value.script;
  }
  if (value.timeoutMs !== undefined) {
    if (typeof value.timeoutMs !== 'number' || !Number.isFinite(value.timeoutMs)
      || value.timeoutMs <= 0 || value.timeoutMs > 900_000) {
      return { ok: false, error: 'Invalid timeoutMs.' };
    }
    body.timeoutMs = value.timeoutMs;
  }
  return { ok: true, body };
}

export function validateMcpBody(value: unknown, op: McpOperation): Validation<McpRequestBody> {
  if (!isRecord(value)) return { ok: false, error: 'Body must be a JSON object.' };
  if (typeof value.serverId !== 'string' || !(MCP_SERVER_IDS as readonly string[]).includes(value.serverId)) {
    return { ok: false, error: 'Unknown MCP server.' };
  }
  if (typeof value.runtimeKey !== 'string' || value.runtimeKey.length === 0 || value.runtimeKey.length > 512) {
    return { ok: false, error: 'Invalid runtimeKey.' };
  }
  const env: Record<string, string> = {};
  if (value.env !== undefined) {
    if (!isRecord(value.env)) return { ok: false, error: 'Invalid env.' };
    const entries = Object.entries(value.env);
    if (entries.length > 64) return { ok: false, error: 'Invalid env.' };
    for (const [name, val] of entries) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof val !== 'string' || val.length > 16_384) {
        return { ok: false, error: 'Invalid env.' };
      }
      env[name] = val;
    }
  }
  const body: McpRequestBody = {
    serverId: value.serverId as WorkerMcpServerId,
    runtimeKey: value.runtimeKey,
    env,
  };
  if (op === 'call') {
    if (typeof value.tool !== 'string' || value.tool.length === 0 || value.tool.length > 256) {
      return { ok: false, error: 'Invalid tool.' };
    }
    body.tool = value.tool;
    if (value.args !== undefined) body.args = value.args;
  }
  return { ok: true, body };
}

// ---------------------------------------------------------------------------
// Route registration
// ---------------------------------------------------------------------------

export interface InternalRoutesOptions {
  role?: ServiceRole;
  /** Defaults to process.env.WORKER_SHARED_SECRET. Never logged. */
  secret?: string;
  /** Injectable for tests; receives already-scrubbed lines. */
  logger?: (line: string) => void;
}

// Rate sanity (design): generous fixed window per IP on the POST
// routes — the only legitimate caller is the API service, so this is
// a runaway/abuse brake, not a quota. Health is exempt (platform
// health checks + API wake pings).
const RATE_MAX = 300;
const RATE_WINDOW_MS = 60_000;

/** JSON body parser with a hard byte cap. Hand-rolled instead of
 * express.json for one reason: body-parser destroys the socket when
 * the limit trips, so the API service sees ECONNRESET instead of a
 * clean 413 it can log/fall back on. This parser stops BUFFERING at
 * the cap but keeps draining (discarding) to end-of-body, then
 * answers 413. Draining is safe here because auth runs before this
 * middleware — only the secret-holding API service can reach it —
 * and a runaway stream is still cut off at cap + 64 MB. Malformed
 * JSON is a 400; a non-JSON content type leaves req.body undefined
 * and validation answers 400. */
function jsonBodyWithCap(limitBytes: number): RequestHandler {
  return (req, _res, next) => {
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    const isJson = contentType.startsWith('application/json');
    const chunks: Buffer[] = [];
    let buffered = 0;
    let total = 0;
    let settled = false;
    const fail = (status: number, message: string): void => {
      if (settled) return;
      settled = true;
      const err = new Error(message) as Error & { status: number };
      err.status = status;
      next(err);
    };
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limitBytes + 64 * 1024 * 1024) {
        req.destroy();
        fail(413, 'payload too large');
        return;
      }
      if (isJson && buffered + chunk.length <= limitBytes) {
        chunks.push(chunk);
        buffered += chunk.length;
      }
    });
    req.on('end', () => {
      if (settled) return;
      if (total > limitBytes) {
        fail(413, 'payload too large');
        return;
      }
      settled = true;
      if (!isJson || buffered === 0) {
        req.body = undefined;
        next();
        return;
      }
      try {
        req.body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      } catch {
        const err = new Error('Malformed JSON body.') as Error & { status: number };
        err.status = 400;
        next(err);
        return;
      }
      next();
    });
    req.on('error', () => fail(400, 'Request body read failed.'));
  };
}

/** Register the internal surface on an Express app.
 *
 * Worker role: health + the three secret-gated POSTs; any other
 * /internal path or method is 404.
 * Api/all role: the whole /internal tree is 404 — the routes do not
 * exist on the public service, even with a valid secret. Register
 * this BEFORE CORS/body-parsers/SPA catch-all so nothing else can
 * answer (or add headers to) an /internal request.
 *
 * Returns the resolved role. */
export function registerInternalRoutes(app: Express, opts: InternalRoutesOptions = {}): ServiceRole {
  const role = opts.role ?? resolveServiceRole();
  const secret = opts.secret ?? process.env.WORKER_SHARED_SECRET;
  const log = opts.logger ?? ((line: string) => console.log(line));

  if (role !== 'worker') {
    app.use('/internal', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.status(404).json({ error: 'not found' });
    });
    return role;
  }

  if (!secret) {
    // Fail closed, loudly: health answers, every POST is 401.
    log('[worker] WORKER_SHARED_SECRET is not set — internal POST routes will refuse every call.');
  }

  const rateBuckets = new Map<string, { windowStart: number; count: number }>();
  const rateGuard: RequestHandler = (req, res, next) => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    if (rateBuckets.size > 1000) {
      for (const [k, v] of rateBuckets) {
        if (now - v.windowStart > RATE_WINDOW_MS) rateBuckets.delete(k);
      }
    }
    let bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.windowStart > RATE_WINDOW_MS) {
      bucket = { windowStart: now, count: 0 };
      rateBuckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > RATE_MAX) {
      log(`[worker] ${req.method} ${req.path} 429`);
      res.status(429).json({ error: 'rate limited' });
      return;
    }
    next();
  };

  // Auth BEFORE body parsing: an unauthenticated caller must not be
  // able to make the worker buffer a 32 MB JSON body.
  const secretGuard: RequestHandler = (req, res, next) => {
    if (!timingSafeSecretEqual(req.headers['x-worker-secret'], secret)) {
      log(`[worker] ${req.method} ${req.path} 401`);
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };

  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };

  app.get('/internal/health', noStore, (_req: Request, res: Response) => {
    res.status(200).json({ ok: true, role: 'worker' });
  });

  app.post(
    '/internal/verify',
    noStore,
    rateGuard,
    secretGuard,
    jsonBodyWithCap(VERIFY_BODY_LIMIT_BYTES),
    (req: Request, res: Response) => {
      void (async () => {
        const validated = validateVerifyBody(req.body);
        if (!validated.ok) {
          log(`[worker] POST /internal/verify 400`);
          res.status(400).json({ error: validated.error });
          return;
        }
        if (!verifyHandler) {
          log('[worker] POST /internal/verify 501 (not wired)');
          res.status(501).json({ error: 'not-wired' });
          return;
        }
        try {
          const result = await verifyHandler(validated.body);
          log(`[worker] POST /internal/verify 200 kind=${validated.body.kind}`);
          res.status(200).json(result);
        } catch (err) {
          const message = scrubWorkerText(err instanceof Error ? err.message : String(err), secret);
          log(`[worker] POST /internal/verify 500 ${message}`);
          if (!res.headersSent) res.status(500).json({ error: message || 'internal error' });
        }
      })();
    },
  );

  const mcpRoute = (op: McpOperation): RequestHandler[] => [
    noStore,
    rateGuard,
    secretGuard,
    jsonBodyWithCap(MCP_BODY_LIMIT_BYTES),
    (req: Request, res: Response) => {
      void (async () => {
        const validated = validateMcpBody(req.body, op);
        if (!validated.ok) {
          log(`[worker] POST /internal/mcp/${op} 400`);
          res.status(400).json({ error: validated.error });
          return;
        }
        if (!mcpHandler) {
          log(`[worker] POST /internal/mcp/${op} 501 (not wired)`);
          res.status(501).json({ error: 'not-wired' });
          return;
        }
        try {
          const result = await mcpHandler(op, validated.body);
          // serverId is allowlist-validated; runtimeKey/env/args are
          // never logged.
          log(`[worker] POST /internal/mcp/${op} 200 server=${validated.body.serverId}`);
          res.status(200).json(result ?? {});
        } catch (err) {
          const message = scrubWorkerText(err instanceof Error ? err.message : String(err), secret);
          log(`[worker] POST /internal/mcp/${op} 500 ${message}`);
          if (!res.headersSent) res.status(500).json({ error: message || 'internal error' });
        }
      })();
    },
  ];
  app.post('/internal/mcp/list', ...mcpRoute('list'));
  app.post('/internal/mcp/call', ...mcpRoute('call'));

  // Any other /internal path or method: 404 (no 405 — surface stays
  // indistinguishable from absent).
  app.use('/internal', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).json({ error: 'not found' });
  });

  // Body-parser failures (413 too large, 400 malformed JSON) as JSON,
  // scrubbed — never Express's default HTML error page.
  app.use('/internal', (err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const rawStatus = (err as { status?: unknown; statusCode?: unknown } | null)?.status
      ?? (err as { statusCode?: unknown } | null)?.statusCode;
    const status = typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
    const message = status === 413
      ? 'payload too large'
      : scrubWorkerText(err instanceof Error ? err.message : 'internal error', secret);
    log(`[worker] ${req.method} ${req.path} ${String(status)}`);
    res.status(status).json({ error: message || 'internal error' });
  });

  return role;
}

/** The complete worker-role Express app: internal routes + 404 for
 * everything else (no /api, no static, no auth, no CORS). server.ts
 * boots exactly this in worker role and skips every other init
 * (Firebase, key pools, catalog, MCP boot, frontend dist gate), so
 * the worker starts with only SERVICE_ROLE + WORKER_SHARED_SECRET. */
export function createWorkerApp(opts: InternalRoutesOptions = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  // Render terminates TLS at a single proxy hop (same as the API app);
  // req.ip then keys the rate brake on the real caller.
  app.set('trust proxy', 1);
  registerInternalRoutes(app, { ...opts, role: 'worker' });
  app.use((_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).json({ error: 'not found' });
  });
  return app;
}
