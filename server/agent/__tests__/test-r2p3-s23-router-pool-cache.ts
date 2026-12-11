// Pass-3 audit round 2, slice 23 (router) — L6 behaviour test.
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s23-router-pool-cache.ts
// Exit 0 on pass, non-zero on failure.
//
// No env/dashboard/secrets keys in this process, so
// hasAnyConfiguredRouterKey can only answer true from the Firestore
// pool. A fake per-turn pool cache stands in for the gate's reads:
// the configured-check must consult it (same googleSub) instead of
// re-reading the pool docs uncached — pre-fix it ignored the cache
// and read the (empty) real pool, answering false.

import type { PoolReadCache } from '../../router/keys.ts';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r2p3-s23-pool-'));
process.chdir(TMP_DIR);

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEY;
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';

const routerKeys = await import('../../router/keys.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

await check('L6: hasAnyConfiguredRouterKey consults the threaded pool cache', async () => {
  let reads = 0;
  const cache: PoolReadCache = {
    googleSub: 'uid-x',
    read: (provider) => {
      reads += 1;
      return Promise.resolve(provider === 'gemini' ? [{} as never] : []);
    },
  };
  const configured = await routerKeys.hasAnyConfiguredRouterKey({ ownerKey: 'legacy', googleSub: 'uid-x', poolCache: cache });
  assert.strictEqual(configured, true, 'a configured pool key seen through the cache must answer true (pre-fix: uncached re-read answered false)');
  assert.strictEqual(reads, 1, 'the check must short-circuit on the first cached provider with a key');
});

await check('L6: a cache for another googleSub is never consulted', async () => {
  let reads = 0;
  const cache: PoolReadCache = {
    googleSub: 'uid-other',
    read: () => {
      reads += 1;
      return Promise.resolve([{} as never]);
    },
  };
  const configured = await routerKeys.hasAnyConfiguredRouterKey({ ownerKey: 'legacy', googleSub: 'uid-x', poolCache: cache });
  assert.strictEqual(reads, 0, 'another account\'s cached pool must never be read');
  assert.strictEqual(configured, false, 'with no keys anywhere the answer stays false');
});

if (failures.length > 0) {
  console.error(`r2p3-s23-router-pool-cache: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r2p3-s23-router-pool-cache: all ${String(checks)} checks passed`);
