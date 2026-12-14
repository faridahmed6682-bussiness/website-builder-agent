// Worker-role boot — shared by server.ts (SERVICE_ROLE=worker,
// dev/rollback path) and server/workerAppMain.ts (slim production
// worker, dist-server/worker-app.js spawned by the bare
// dist-server/worker.js supervisor, P07).
//
// Imports ONLY internalRoutes + wireExecutors + keyScrub +
// memoryInstrumentation (node:v8 only) beyond node builtins: keep
// it that way — the slim bundle's RSS win is exactly this import
// list, and test-ram-slim-worker pins the bundle externals.

import http from 'node:http';
import { scrubKeyMaterial, installConsoleScrub, scrubbedErrorText } from '../agent/keyScrub.ts';
import { formatMemoryUsage } from '../agent/memoryInstrumentation.ts';
import { createWorkerApp, resolveWorkerSecret } from './internalRoutes.ts';
import { wireWorkerExecutors } from './wireExecutors.ts';
import { closeMcpExecutor } from './mcpExecutor.ts';
import { killActiveVerifyTrees } from './verifyExecutor.ts';

/** Port resolution identical to server.ts resolvePort (flag > PORT
 * > 3000). Duplicated deliberately: importing server.ts would
 * defeat the slim entry. Keep the two in sync. */
function resolveWorkerPort(): number {
  const portFlagIdx = process.argv.findIndex((arg) => arg === '--port' || arg === '-p');
  if (portFlagIdx !== -1 && process.argv[portFlagIdx + 1]) {
    const parsed = Number(process.argv[portFlagIdx + 1]);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  const eqFlag = process.argv.find((arg) => arg.startsWith('--port='));
  if (eqFlag) {
    const parsed = Number(eqFlag.split('=')[1]);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return Number(process.env.PORT) || 3000;
}

let crashHandlersRegistered = false;

/** Boot the worker surface. Fail closed on a misconfigured
 * service: the slim entry is worker-only, so SERVICE_ROLE unset is
 * fine there, but api/all means the wrong startCommand/env
 * pairing — refuse rather than guess a surface. (server.ts only
 * calls this after resolveServiceRole() === 'worker'.)
 *
 * opts.secret: explicit shared secret (bootstrap-scrubbed slim
 * entry passes it from the fd pipe; it is then absent from the
 * process env). Omit to read WORKER_SHARED_SECRET from env
 * (server.ts rollback path — residual: generated code running as
 * the same UID can read /proc/<pid>/environ there; the slim entry
 * exists partly to close that). */
export function startWorker(opts: { secret?: string } = {}): http.Server {
  installConsoleScrub();
  const raw = (process.env.SERVICE_ROLE ?? '').trim().toLowerCase();
  if (raw !== '' && raw !== 'worker') {
    throw new Error('worker entry requires SERVICE_ROLE=worker (or unset)');
  }

  // Crash handlers: server.ts registers its own pair at module
  // scope for api/all; the slim entry would otherwise lose them.
  // Guarded so worker-via-server.ts does not double-register.
  if (!crashHandlersRegistered) {
    crashHandlersRegistered = true;
    process.on('unhandledRejection', (reason) => {
      console.error(
        '[worker] [unhandledRejection]',
        scrubbedErrorText(reason),
        formatMemoryUsage(),
      );
      process.exit(1);
    });
    process.on('uncaughtException', (err) => {
      console.error('[worker] [uncaughtException]', scrubbedErrorText(err), formatMemoryUsage());
      process.exit(1);
    });
  }

  // P05 wiring before listen: real verify/MCP/close executors
  // behind the S05 hooks. The executors=wired boot-log token is
  // the proof — a forgotten wiring degrades silently to local
  // fallback on the API box (501 tripwire + this log line).
  wireWorkerExecutors();
  const app = createWorkerApp(
    'secret' in opts ? { secret: opts.secret } : {},
  );
  const server = http.createServer(app);
  // Verify jobs run minutes; headers still bounded (server.ts parity).
  server.requestTimeout = 0;
  server.headersTimeout = 65_000;
  server.maxConnections = 256;
  const port = resolveWorkerPort();
  let listening = false;
  server.on('error', (err) => {
    console.error('[worker] HTTP server error:', scrubKeyMaterial(String(err)));
    // A06-L2: listen failure must exit for platform restart.
    if (!listening) process.exit(1);
  });
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[worker] ${signal} received — stopping... ${formatMemoryUsage()}`);
    const forced = setTimeout(() => process.exit(0), 10_000);
    forced.unref();
    // P12 §3: close MCP children explicitly — credential-holding
    // processes must not rely on parent death / stdin EOF. Raced
    // so a hung close cannot block exit past the grace timer.
    killActiveVerifyTrees();
    void Promise.race([
      closeMcpExecutor().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 8_000)),
    ]).finally(() => {
      server.close(() => process.exit(0));
      // Idle keep-alive sockets must not hold the port past grace.
      server.closeIdleConnections?.();
    });
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  const secretConfigured = resolveWorkerSecret(
    'secret' in opts ? opts.secret : process.env.WORKER_SHARED_SECRET,
  ) !== undefined;
  server.listen(port, '0.0.0.0', () => {
    listening = true;
    console.log(`[worker] role=worker executors=wired listening on port ${String(port)} (shared secret ${secretConfigured ? 'configured' : 'NOT configured (missing or <32 chars) — internal POSTs will refuse'})`);
  });
  return server;
}
