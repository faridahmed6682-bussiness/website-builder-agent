// Audit Pass1 F1 (A01/A22/A28) — guard helpers + source pins for
// Critical/High fixes. Run: npx tsx server/agent/__tests__/test-audit-pass1-f1.ts
import assert from 'node:assert';
import fs from 'node:fs/promises';
import {
  decodeStaticPath,
  isLoopbackAddress,
  validPort,
  trustProxyEnabled,
  isCrossSiteMutation,
  generatedImageExtension,
  sessionScopedImageName,
  mintShareToken,
  verifyShareToken,
  SlidingWindowBuckets,
} from '../auditPass1Guards.ts';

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

await check('A22-C1 decodeStaticPath rejects encoded separators/NUL/malformed', () => {
  assert.deepStrictEqual(decodeStaticPath('/%73ession_victim/index.html'), { ok: true, path: '/session_victim/index.html' });
  assert.deepStrictEqual(decodeStaticPath('/a%2fb'), { ok: false });
  assert.deepStrictEqual(decodeStaticPath('/a%5cb'), { ok: false });
  assert.deepStrictEqual(decodeStaticPath('/a%00b'), { ok: false });
  assert.deepStrictEqual(decodeStaticPath('/%2e%2e/%2e%2e/etc'), { ok: true, path: '/../../etc' });
  assert.deepStrictEqual(decodeStaticPath('/%zz'), { ok: false });
  assert.deepStrictEqual(decodeStaticPath('/normal/path.js'), { ok: true, path: '/normal/path.js' });
});

await check('A01-M4 loopback detection', () => {
  assert.ok(isLoopbackAddress('127.0.0.1'));
  assert.ok(isLoopbackAddress('::1'));
  assert.ok(isLoopbackAddress('::ffff:127.0.0.1'));
  assert.ok(!isLoopbackAddress('203.0.113.9'));
  assert.ok(!isLoopbackAddress(undefined));
});

await check('A01-L10 validPort', () => {
  assert.strictEqual(validPort('3000'), 3000);
  assert.strictEqual(validPort('0'), null);
  assert.strictEqual(validPort('70000'), null);
  assert.strictEqual(validPort('abc'), null);
  assert.strictEqual(validPort('3.5'), null);
});

await check('A28-H5 trust proxy gating', () => {
  assert.strictEqual(trustProxyEnabled({}), false);
  assert.strictEqual(trustProxyEnabled({ RENDER_EXTERNAL_URL: 'https://x.onrender.com' }), true);
  assert.strictEqual(trustProxyEnabled({ TRUST_PROXY: '1' }), true);
  assert.strictEqual(trustProxyEnabled({ TRUST_PROXY: '0', RENDER_EXTERNAL_URL: 'https://x' }), false);
});

await check('A01-L7 cross-site mutation detection', () => {
  assert.ok(isCrossSiteMutation({ 'sec-fetch-site': 'cross-site' }, 'app.example', []));
  assert.ok(isCrossSiteMutation({ origin: 'https://evil.example' }, 'app.example', []));
  assert.ok(!isCrossSiteMutation({ origin: 'https://app.example' }, 'app.example', []));
  assert.ok(!isCrossSiteMutation({}, 'app.example', []));
  assert.ok(isCrossSiteMutation({ origin: 'null' }, 'app.example', []));
  assert.ok(!isCrossSiteMutation({ origin: 'null', 'x-nexus-pairing': 'abc' }, 'app.example', []));
});

await check('A22-M2 image sniffing + session-scoped names', () => {
  // B16-L2/C16-L1 full structure: sig + IHDR chunk (len+type+13 data
  // +CRC) + IEND as the FINAL 12-byte chunk (len 0 + type + CRC).
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(4), Buffer.from('IHDR'), Buffer.alloc(17), Buffer.alloc(4), Buffer.from('IEND'), Buffer.alloc(4)]);
  assert.strictEqual(generatedImageExtension(png), 'png');
  assert.strictEqual(generatedImageExtension(Buffer.from('<html>nope</html>')), null);
  assert.strictEqual(generatedImageExtension(Buffer.alloc(0)), null);
  const a = sessionScopedImageName('hero', 'session_one');
  const b = sessionScopedImageName('hero', 'session_two');
  assert.notStrictEqual(a, b);
  assert.ok(a.startsWith('hero-'));
});

await check('A22-H3 share token bound to segment + expiry', () => {
  const secret = 's'.repeat(40);
  const token = mintShareToken(secret, 'session_x', 60_000, 1_000_000);
  assert.ok(verifyShareToken(secret, 'session_x', token, 1_030_000));
  assert.ok(!verifyShareToken(secret, 'session_y', token, 1_030_000));
  assert.ok(!verifyShareToken(secret, 'session_x', token, 2_000_000));
  assert.ok(!verifyShareToken(secret, 'session_x', 'garbage', 1_030_000));
});

await check('A28-L2/L5/M1 sliding window, IP max, cost', () => {
  const buckets = new SlidingWindowBuckets(3);
  const t0 = 1_000_000;
  assert.ok(buckets.check(['pair:a', 'ip:1'], [2, 12], 60_000, t0).allowed);
  assert.ok(buckets.check(['pair:a', 'ip:1'], [2, 12], 60_000, t0 + 1000).allowed);
  const refused = buckets.check(['pair:a', 'ip:1'], [2, 12], 60_000, t0 + 2000);
  assert.ok(!refused.allowed && refused.retryAfterSeconds > 0);
  // A different pairing on the same IP still passes (CGNAT fairness).
  assert.ok(buckets.check(['pair:b', 'ip:1'], [2, 12], 60_000, t0 + 2000).allowed);
  // Sliding: after the first hit ages out, one more fits.
  assert.ok(buckets.check(['pair:a', 'ip:1'], [2, 12], 60_000, t0 + 60_001).allowed);
  // Cost charging.
  const cost = new SlidingWindowBuckets();
  assert.ok(cost.check(['k'], 10, 60_000, t0, 8).allowed);
  assert.ok(!cost.check(['k'], 10, 60_000, t0, 3).allowed);
  assert.ok(cost.check(['k'], 10, 60_000, t0, 2).allowed);
});

await check('source pins: isolation, gates, quotas', async () => {
  const server = await fs.readFile(new URL('../../../server.ts', import.meta.url), 'utf-8');
  assert.ok(server.includes("frame-ancestors 'self'"), 'CSP sandbox on previews');
  assert.ok(server.includes('Service-Worker-Allowed'), 'scoped SW header');
  assert.ok(!server.includes("setHeader('Service-Worker-Allowed', '/')"), 'never root SW');
  assert.ok(server.includes('FREE_TIER_DISABLED'), 'live start free-tier gate');
  assert.ok(server.includes('MAX_SESSION_PROJECT_BYTES'), 'disk quota');
  assert.ok(server.includes('activeChatTurns'), 'chat concurrency cap');
  assert.ok(server.includes("app.post('/api/projects/:id/share-token'"), 'share token endpoint');
  assert.ok(server.includes('if (trustProxyEnabled(process.env))'), 'conditional trust proxy');
  const app = await fs.readFile(new URL('../../../src/App.tsx', import.meta.url), 'utf-8');
  const coder = await fs.readFile(new URL('../../../src/components/GoogleAIStudioCoderView.tsx', import.meta.url), 'utf-8');
  // The word may appear in comments ("no allow-same-origin"); the
  // invariant is that no sandbox ATTRIBUTE grants it.
  assert.ok(!/sandbox="[^"]*allow-same-origin/.test(app), 'App preview iframes isolated');
  assert.ok(!/sandbox="[^"]*allow-same-origin/.test(coder), 'Coder preview iframes isolated');
});

if (failures.length > 0) {
  console.error(`\n${String(failures.length)}/${String(checks)} checks FAILED`);
  process.exit(1);
}
console.log(`\nAll ${String(checks)} checks passed.`);
