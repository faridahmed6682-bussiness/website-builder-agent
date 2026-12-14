// Slim worker supervisor entry (P07): the production worker
// service runs `node dist-server/worker.js` (render.yaml
// website-builder-worker). This file is deliberately BARE — node
// builtins only, no workerBoot import in any form — because
// esbuild hoists a bundle's external imports to the top and
// evaluates them at startup: a supervisor importing the worker
// graph (even dynamically) loads express/firebase-admin/octokit/
// MCP SDK itself (~120 MB RSS measured) on top of the real worker
// child. The actual worker is the sibling bundle
// dist-server/worker-app.js (server/workerAppMain.ts -> workerBoot),
// spawned here as a child. Keep this file import-free beyond
// builtins; test-ram-slim-worker pins both bundles.
//
// Bootstrap secret scrub: generated code executes on the worker
// box (verify build/test). Its env is allowlist-scrubbed, but as
// the same UID it could read /proc/<worker-pid>/environ and
// recover WORKER_SHARED_SECRET from the initial environment
// snapshot (deleting process.env does NOT rewrite /proc environ).
// So the child is spawned with the secret REMOVED from its env,
// passed over an inherited pipe (fd 3); the child holds it in
// heap only and its /proc environ never contains it. This
// supervisor's own /proc environ still contains the secret —
// generated code could read the SUPERVISOR's environ instead.
// Pass4 C1 mitigation: verify children run with sibling environs bind-masked
// (user+mount namespace + capability drop, probed in
// verifyExecutor) whenever the platform allows unprivileged user
// namespaces, which closes that read; when it does not, MCP
// runtimes are purged + gated for the verify duration so MCP
// credentials are not resident, but this supervisor's environ
// remains readable to same-UID generated code. Residual,
// honestly: that fallback is only fully closed by a different
// UID / hidepid sandbox, which Render free does not offer. (The
// server.ts SERVICE_ROLE=worker rollback path carries the same
// residual in-process, plus the secret in the worker's own
// environ.)
//
// Supervisor cost: bare node (~60 MB RSS on this VM class) stays
// resident forwarding SIGTERM/SIGINT and exiting with the child's
// code. Net vs the full-bundle worker parent (~220-235 MB): slim
// child (~125 MB) + supervisor (~60 MB) still saves ~35-50 MB of
// cgroup peak, and the verify/MCP child headroom is the slim
// child's. Numbers measured in test-ram-slim-worker.
//
// Dev: WORKER_SHARED_SECRET=… npx tsx server/workerMain.ts spawns
// workerAppMain.ts via the tsx loader (run from the repo root so
// --import tsx resolves); or run workerAppMain.ts directly.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BOOTSTRAPPED_ENV = 'NEXUS_WORKER_BOOTSTRAPPED';
const SECRET_FD = 3;

// C23-L1: supervisor logs are unpatched (bare entry) — scrub the
// message templates manually: flatten CR/LF and strip the shared
// secret value if it ever appears in an error string.
function scrubSupervisorLog(message: string): string {
  let out = String(message).replace(/[\r\n]+/g, ' | ');
  const secretValue = process.env.WORKER_SHARED_SECRET;
  if (secretValue && out.includes(secretValue)) out = out.split(secretValue).join('[key-redacted]');
  return out.replace(/authorization\s*[:=]\s*\S+(?:\s+\S+)?/gi, '[key-redacted]');
}
function fatal(message: string): never {
  console.error(`[worker] Fatal startup error: ${scrubSupervisorLog(message)}`);
  process.exit(1);
}

const entry = process.argv[1] ?? '';
const entryDir = path.dirname(path.resolve(entry));
const isTsEntry = /\.tsx?$/.test(entry);
const appEntry = isTsEntry
  ? path.join(entryDir, 'workerAppMain.ts')
  : path.join(entryDir, 'worker-app.js');
if (!fs.existsSync(appEntry)) {
  fatal(`worker app bundle not found next to supervisor: ${appEntry} (build:server emits worker.js + worker-app.js as a pair)`);
}

const secret = process.env.WORKER_SHARED_SECRET;
const childEnv: NodeJS.ProcessEnv = { ...process.env };
let scrubbed = false;
if (secret) {
  delete childEnv.WORKER_SHARED_SECRET;
  childEnv[BOOTSTRAPPED_ENV] = '1';
  scrubbed = true;
}

const childArgs = [
  ...process.execArgv,
  ...(isTsEntry ? ['--import', 'tsx'] : []),
  appEntry,
  ...process.argv.slice(2),
];
const child = spawn(process.execPath, childArgs, {
  env: childEnv,
  stdio: scrubbed
    ? ['inherit', 'inherit', 'inherit', 'pipe']
    : ['inherit', 'inherit', 'inherit'],
});

child.on('error', (err) => {
  fatal(`failed to spawn worker app: ${err.message}`);
});

if (scrubbed) {
  const secretPipe = child.stdio[SECRET_FD];
  if (secretPipe && 'write' in secretPipe) {
    secretPipe.on('error', () => undefined);
    secretPipe.end(secret);
  }
}

// A15-L9: forward the signal, then escalate to SIGKILL after a
// grace period so a hung child cannot block platform shutdown
// until the force-kill. Timer is cleared when the child exits.
let killTimer: ReturnType<typeof setTimeout> | undefined;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    child.kill(signal);
    killTimer ??= setTimeout(() => {
      console.error(scrubSupervisorLog('[worker] child did not exit within 10s of shutdown signal — SIGKILL'));
      child.kill('SIGKILL');
    }, 10_000);
  });
}
child.on('exit', (code, signal) => {
  if (killTimer) clearTimeout(killTimer);
  if (signal) {
    // Die by the same signal so the platform sees the truth.
    process.kill(process.pid, signal);
    setTimeout(() => process.exit(1), 1_000).unref();
    return;
  }
  process.exit(code ?? 1);
});
