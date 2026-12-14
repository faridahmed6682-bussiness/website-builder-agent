// Audit Pass2 F1 (B01/B22/B28) — regression tests for Critical/High
// fixes: project-dir stem root overwrite, share-token v2 binding,
// archive secret-dir exclusion, route normalisation, voice IP
// derivation, bucket cost clamp. Run:
//   npx tsx server/agent/__tests__/test-audit-pass2-f1.ts
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  mintShareToken,
  verifyShareToken,
  shareTokenExpiry,
  normalizeRoutePath,
  throttleIpKey,
  clientIpFromForwarded,
  sessionScopedImageName,
  SlidingWindowBuckets,
} from '../auditPass1Guards.ts';
import { isArchiveExcludedPath } from '../secretDenyList.ts';
import { projectDirStem } from '../sessionOwnership.ts';

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok - ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.error(`  FAIL - ${name}: ${msg}`);
  }
}

await check('B01-H1/B22-C1 projectDirStem never resolves to projects root', () => {
  for (const id of ['.', '..', '', 'a.b', 'a/b', '...']) {
    const stem = projectDirStem(id);
    assert.ok(stem !== '.' && stem !== '..' && !stem.includes('/'), `${id} -> ${stem}`);
    const resolved = path.resolve('/srv/projects', stem);
    assert.ok(resolved.startsWith('/srv/projects/'), resolved);
  }
  // Dotted ids no longer collide with their sanitised twin.
  assert.notStrictEqual(projectDirStem('a.b'), projectDirStem('a_b'));
  assert.strictEqual(projectDirStem('session_abc-123'), 'session_abc-123');
});

await check('B28-H1 normalizeRoutePath classification variants', () => {
  assert.strictEqual(normalizeRoutePath('/API/GEMINI/CHAT/'), '/api/gemini/chat');
  assert.strictEqual(normalizeRoutePath('http://example.com/api/tools/bash?x=1'), '/api/tools/bash');
  assert.strictEqual(normalizeRoutePath('/api//tools/./bash'), '/api/tools/bash');
  assert.strictEqual(normalizeRoutePath('/api/tools/../tools/bash'), '/api/tools/bash');
  assert.strictEqual(normalizeRoutePath('/api/health#frag'), '/api/health');
  assert.strictEqual(normalizeRoutePath('/'), '/');
});

await check('B22-M2 share token v2 binds owner + epoch, old format rejected', () => {
  const secret = 'test-secret-test-secret-test-secret';
  const now = 1_700_000_000_000;
  const token = mintShareToken(secret, 'seg1', 60_000, now, 'pairing:owner1', 3);
  assert.strictEqual(token.split('.').length, 3);
  assert.ok(verifyShareToken(secret, 'seg1', token, now + 1000, 'pairing:owner1', 3));
  assert.ok(!verifyShareToken(secret, 'seg1', token, now + 1000, 'pairing:other', 3));
  assert.ok(!verifyShareToken(secret, 'seg1', token, now + 1000, 'pairing:owner1', 4));
  assert.ok(!verifyShareToken(secret, 'seg2', token, now + 1000, 'pairing:owner1', 3));
  assert.ok(!verifyShareToken(secret, 'seg1', token, now + 120_000, 'pairing:owner1', 3));
  assert.strictEqual(shareTokenExpiry(token), now + 60_000);
  // Pre-v2 two-part token shape is refused.
  assert.ok(!verifyShareToken(secret, 'seg1', `${String(now + 60_000)}.deadbeef`, now, 'pairing:owner1', 3));
});

await check('B22-H1 archive exclusion is path-aware', () => {
  for (const rel of ['.aws/config', '.docker/config.json', '.kube/config', '.ssh/id_rsa',
    '.env', 'src/.hidden', '.share-token-secret', 'data/share-token-epochs.json',
    'share-token-epochs.json', '.gnupg/pubring.kbx']) {
    assert.ok(isArchiveExcludedPath(rel), rel);
  }
  for (const rel of ['src/App.tsx', 'index.html', '.gitignore', '.editorconfig', 'package.json']) {
    assert.ok(!isArchiveExcludedPath(rel), rel);
  }
});

await check('B01-L4/B28-H3 voice IP derivation + IPv6 /64 aggregation', () => {
  assert.strictEqual(clientIpFromForwarded('1.2.3.4, 5.6.7.8', '9.9.9.9', true), '5.6.7.8');
  assert.strictEqual(clientIpFromForwarded('1.2.3.4, 5.6.7.8', '9.9.9.9', false), '9.9.9.9');
  assert.strictEqual(throttleIpKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.strictEqual(
    throttleIpKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'),
    throttleIpKey('2001:db8:1:2:1111:2222:3333:4444'),
  );
  assert.strictEqual(throttleIpKey(''), 'unknown');
});

await check('B28-L1 bucket cost clamp — cost > max is not a permanent 429', () => {
  const buckets = new SlidingWindowBuckets(100);
  const now = 1_700_000_000_000;
  const verdict = buckets.check(['k'], 10, 60_000, now, 50);
  assert.ok(verdict.allowed, JSON.stringify(verdict));
  const second = buckets.check(['k'], 10, 60_000, now + 1000, 1);
  assert.ok(!second.allowed);
  assert.ok(second.retryAfterSeconds >= 1 && second.retryAfterSeconds <= 60);
});

await check('B22-M8 generated image names are unguessable per call', () => {
  const a = sessionScopedImageName('hero', 'session_x');
  const b = sessionScopedImageName('hero', 'session_x');
  assert.notStrictEqual(a, b);
  assert.ok(a.startsWith('hero-'));
});

await check('server wiring pins (stem routes, strict OAuth, normalised guard)', async () => {
  const server = await fs.readFile(new URL('../../../server.ts', import.meta.url), 'utf-8');
  assert.ok(server.includes("rawId === '.'"), 'dot id rejected');
  assert.ok(server.includes('projectDirStem(rawId)'), 'files/restore stem');
  assert.ok(server.includes('!cookiePairing || !bound.pairingId || cookiePairing !== bound.pairingId'),
    'OAuth callback strict pairing');
  assert.ok(server.includes('normalizeRoutePath(req.originalUrl'), 'normalised classification');
  assert.ok(server.includes("share-token/revoke"), 'share revoke route');
  assert.ok(server.includes('reserveProjectBytes'), 'quota reservations');
  assert.ok(server.includes('no allow-same-origin'), 'preview stays opaque-origin');
});

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.error(`FAILURES:\n${failures.join('\n')}`);
  process.exit(1);
}
