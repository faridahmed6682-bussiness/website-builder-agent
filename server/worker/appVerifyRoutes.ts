// App build-verify bridge (audit pass 4/5 parity): the Android app's
// verify_build was on-device static checks only, while the site runs
// a real build on the heavy worker. This route lets the signed-in
// OWNER's app ship its project files here; the API service only
// materialises them to a temp dir and forwards to the worker via
// remoteVerify — it never executes the build itself (512 MB light
// service), and a worker failure is an honest 503, never a local
// fallback execution.
//
//   POST /api/verify/build  { files: [{ path, contentB64 }] }
//     -> 200 { ok, exitCode, stdout, stderr, durationMs, advisory? }
//     -> 401 signed out / rejected Bearer, 403 non-owner,
//        400/413 invalid or oversized payload, 409 verify busy,
//        503 worker unavailable (app falls back to on-device check)
//
// Owner-only by design: a build runs the project's install/build
// scripts on the worker, so this is never offered to visitor/free
// accounts. Identity is the same actingIdentityDetailed the MCP
// bridge uses. Caps: 400 files, 6 MiB decoded total (the route gets
// a scoped 10 MB JSON parser in server.ts; base64 inflates ~4/3).
// Secret-shaped paths are refused here; remoteVerify's collector
// additionally stubs .env values and drops secret files before the
// worker payload, exactly as for site turns.
import type { Express, Request, Response } from 'express';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isPlainRecord as isRecord } from '../agent/guards.ts';
import { scrubKeyMaterial } from '../agent/keyScrub.ts';
import { actingIdentityDetailed } from '../mcp/configRoutes.ts';
import { remoteVerify, type VerifyResult } from './verifyExecutor.ts';

export const APP_VERIFY_MAX_FILES = 400;
export const APP_VERIFY_MAX_DECODED_BYTES = 6 * 1024 * 1024;
const APP_VERIFY_MAX_PATH_CHARS = 512;
const APP_VERIFY_OUTPUT_CAP = 24_000;

/** Test seams. Production passes no deps. */
export interface AppVerifyDeps {
  identity?: typeof actingIdentityDetailed;
  verify?: typeof remoteVerify;
}

interface AppVerifyFile {
  path: string;
  bytes: Buffer;
}

const SECRET_SEGMENTS = new Set([
  '.ssh', '.aws', '.gnupg', '.kube', '.docker', 'credentials',
]);

/** True for a safe project-relative path (pure; unit-tested). */
export function isSafeAppVerifyPath(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw || raw.length > APP_VERIFY_MAX_PATH_CHARS) {
    return false;
  }
  if (raw.includes('\\') || raw.includes('\0') || raw.startsWith('/')) return false;
  const segments = raw.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return false;
    const lower = segment.toLowerCase();
    if (SECRET_SEGMENTS.has(lower)) return false;
    if (
      lower === '.env' || lower.startsWith('.env.') ||
      lower.endsWith('.pem') || lower.endsWith('.key') ||
      lower === 'id_rsa' || lower.startsWith('id_rsa.') ||
      lower.includes('secret') || lower.includes('credential')
    ) {
      return false;
    }
  }
  return true;
}

type ParsedFiles =
  | { ok: true; files: AppVerifyFile[] }
  | { ok: false; status: number; error: string };

/** Validate + decode the files payload (pure; unit-tested). */
export function parseAppVerifyFiles(raw: unknown): ParsedFiles {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, status: 400, error: 'files must be a non-empty array.' };
  }
  if (raw.length > APP_VERIFY_MAX_FILES) {
    return {
      ok: false, status: 413,
      error: `Too many files (${String(raw.length)}, max ${String(APP_VERIFY_MAX_FILES)}).`,
    };
  }
  const seen = new Set<string>();
  const files: AppVerifyFile[] = [];
  let total = 0;
  for (const entry of raw) {
    if (!isRecord(entry) || !isSafeAppVerifyPath(entry.path)) {
      return { ok: false, status: 400, error: 'Each file needs a safe project-relative path.' };
    }
    if (seen.has(entry.path)) {
      return { ok: false, status: 400, error: `Duplicate file path: ${entry.path}` };
    }
    seen.add(entry.path);
    const contentB64 = entry.contentB64;
    if (typeof contentB64 !== 'string') {
      return { ok: false, status: 400, error: `contentB64 must be a string (${entry.path}).` };
    }
    // Strict base64: Buffer.from silently ignores junk characters.
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(contentB64) || contentB64.length % 4 !== 0) {
      return { ok: false, status: 400, error: `contentB64 is not valid base64 (${entry.path}).` };
    }
    const bytes = Buffer.from(contentB64, 'base64');
    total += bytes.length;
    if (total > APP_VERIFY_MAX_DECODED_BYTES) {
      return {
        ok: false, status: 413,
        error: `Project is too large to verify via the worker (max ${String(APP_VERIFY_MAX_DECODED_BYTES)} bytes).`,
      };
    }
    files.push({ path: entry.path, bytes });
  }
  if (!seen.has('package.json')) {
    return {
      ok: false, status: 400,
      error: 'Worker build verify needs a package.json at the project root.',
    };
  }
  return { ok: true, files };
}

let verifyInFlight = false;

export function registerAppVerifyRoutes(app: Express, deps: AppVerifyDeps = {}): void {
  const identity = deps.identity ?? actingIdentityDetailed;
  const verify = deps.verify ?? remoteVerify;

  app.post('/api/verify/build', (req: Request, res: Response) => {
    void (async () => {
      res.setHeader('Cache-Control', 'no-store');
      // App timeout/cancel closes the socket: abort the worker call
      // so verifyInFlight (and the large-body slot) frees at once
      // instead of pinning retries to 409 for the whole remote
      // deadline (up to 20 min) after the app already fell back.
      const abort = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) abort.abort();
      });
      let tempDir: string | null = null;
      try {
        const detailed = await identity(req);
        if (detailed.bearerRejected || !detailed.identity) {
          return res.status(401).json({
            error: 'Sign in with Google first — worker build verify needs the owner account.',
          });
        }
        if (!detailed.identity.isOwner) {
          return res.status(403).json({
            error: 'Worker build verify is owner-only.',
          });
        }
        const raw: unknown = req.body ?? {};
        if (!isRecord(raw)) {
          return res.status(400).json({ error: 'Expected a JSON object.' });
        }
        const parsed = parseAppVerifyFiles(raw.files);
        if (!parsed.ok) {
          return res.status(parsed.status).json({ error: parsed.error });
        }
        if (verifyInFlight) {
          return res.status(409).json({
            error: 'A worker build verify is already running — try again shortly.',
          });
        }
        verifyInFlight = true;
        try {
          tempDir = await mkdtemp(path.join(tmpdir(), 'app-verify-'));
          for (const file of parsed.files) {
            const dest = path.join(tempDir, ...file.path.split('/'));
            // Defence in depth: the resolved path must stay inside.
            if (!dest.startsWith(tempDir + path.sep)) {
              return res.status(400).json({ error: `Unsafe file path: ${file.path}` });
            }
            await mkdir(path.dirname(dest), { recursive: true });
            await writeFile(dest, file.bytes);
          }
          const result: VerifyResult | null = await verify(
            { kind: 'build', projectDir: tempDir },
            { signal: abort.signal },
          );
          if (abort.signal.aborted) return undefined;
          if (!result) {
            return res.status(503).json({
              error: 'The build worker is unavailable right now — the app check still applies.',
            });
          }
          return res.json({
            ok: result.exitCode === 0,
            exitCode: result.exitCode,
            stdout: scrubKeyMaterial(result.stdout).slice(0, APP_VERIFY_OUTPUT_CAP),
            stderr: scrubKeyMaterial(result.stderr).slice(0, APP_VERIFY_OUTPUT_CAP),
            durationMs: result.durationMs,
            ...(result.timedOut ? { timedOut: true } : {}),
            ...(result.advisory?.length ? { advisory: result.advisory } : {}),
          });
        } finally {
          verifyInFlight = false;
        }
      } catch {
        if (abort.signal.aborted || res.headersSent || res.destroyed) return undefined;
        return res.status(500).json({ error: 'Worker build verify failed unexpectedly.' });
      } finally {
        if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    })();
  });
}
