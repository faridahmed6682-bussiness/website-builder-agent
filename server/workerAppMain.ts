// Slim worker app entry (P07): bundled to dist-server/worker-app.js
// and spawned by the bare supervisor in server/workerMain.ts
// (dist-server/worker.js, the Render startCommand). Split in two
// because esbuild hoists external imports to the bundle top: a
// supervisor that imports workerBoot — even dynamically — loads
// express/firebase-admin/octokit/MCP SDK itself (~120 MB RSS
// measured), defeating the bootstrap secret scrub's purpose.
//
// Secret arrival: when the supervisor scrubbed it from the env
// (NEXUS_WORKER_BOOTSTRAPPED=1), the secret is read from fd 3 and
// held in heap only; otherwise it comes from the env as usual
// (direct dev run: WORKER_SHARED_SECRET=… npx tsx
// server/workerAppMain.ts — /proc environ residual applies there).

import fs from 'node:fs';
import { startWorker } from './worker/workerBoot.ts';

try {
  if (process.env.NEXUS_WORKER_BOOTSTRAPPED === '1') {
    delete process.env.NEXUS_WORKER_BOOTSTRAPPED;
    let secret = '';
    try {
      secret = fs.readFileSync(3, 'utf8');
    } catch {
      console.error('[worker] bootstrap secret pipe unreadable — internal POSTs will refuse (401)');
    }
    startWorker({ secret });
  } else {
    // A15-L6: dotenv parity with server.ts for direct local runs
    // only — never in production and never on the bootstrapped
    // path above (a stray .env must not re-inject scrubbed vars).
    if (process.env.NODE_ENV !== 'production') { try { process.loadEnvFile(); } catch { /* no .env */ } }
    startWorker();
  }
} catch (err) {
  console.error(
    '[worker] Fatal startup error:',
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
}
