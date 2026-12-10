// /api/tools/file-read secret guard (R2-C1, 2026-12-02): the route used
// to check only path confinement, so any paired caller could read full
// API-key values (.secrets.json, data/router-keys.json) and the server
// token itself (data/.server-auth-token). isForbiddenToolFile is the
// deny check the route now applies.
//
// Run: npx tsx server/agent/__tests__/test-file-read-guard.ts
// Exit 0 on pass, non-zero on failure.

import assert from 'node:assert';

process.env.SERVER_AUTH_TOKEN = 'test-server-token';

const { isForbiddenToolFile } = await import('../../../server.ts');

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const FORBIDDEN = [
  '.secrets.json',
  'data/router-keys.json',
  'data/.server-auth-token',
  '.env',
  '.env.local',
  'data/github-token.enc.json',
  // Per-pairing token file (Feature B slot) — same material, same denial.
  `data/github-token-${'aa'.repeat(16)}.enc.json`,
  'data/github-enc-key',
  'google-services.json',
  'foo.pem',
  'projects/session_123/.env',
  'cert.key',
  // Slice-05 H1: the pool-encryption key file (data/key-pool-enc-key)
  // holds the raw 32-byte AES key decrypting every pool key — denied
  // by basename wherever it sits, including its .corrupt-<ts> backups.
  'data/key-pool-enc-key',
  'key-pool-enc-key',
  'data/key-pool-enc-key.corrupt-1796000000000',
  'projects/session_123/key-pool-enc-key',
  // R2-P1-S05-L2: the fingerprint store (data/key-state.json) holds the
  // full SHA-256 fingerprint of every key value plus per-key
  // diagnostics — denied by basename wherever it sits, including its
  // .corrupt-<ts> backups and .tmp-<pid> write files, which previously
  // escaped every deny check (the live file alone was covered).
  'data/key-state.json',
  'key-state.json',
  'data/key-state.json.corrupt-1796000000000',
  'data/key-state.json.tmp-12345',
  'projects/session_123/key-state.json',
];

for (const p of FORBIDDEN) {
  check(`refused: ${p}`, () => {
    assert.strictEqual(isForbiddenToolFile(p), true, `${p} must never be read through file-read`);
  });
}

const ALLOWED = [
  'server.ts',
  'projects/session_123/index.html',
  'src/App.tsx',
  'package.json',
  'server/agent/geminiService.ts',
  // A20 (L112): this deny-list is ONE layer only — 'data/memory.md'
  // is not forbidden here, but per-pairing readability is enforced
  // separately by isToolPathReadableByOwner (legacy memory is
  // legacy-only: test-r1-filetools-isolation.ts C-1). "Stay readable"
  // holds only for the legacy owner, never for any pairing.
  'data/memory.md',
];

for (const p of ALLOWED) {
  check(`allowed: ${p}`, () => {
    assert.strictEqual(isForbiddenToolFile(p), false, `${p} must stay readable`);
  });
}

if (failures.length > 0) {
  console.error(`file-read-guard: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`file-read-guard: all ${String(checks)} checks passed`);
