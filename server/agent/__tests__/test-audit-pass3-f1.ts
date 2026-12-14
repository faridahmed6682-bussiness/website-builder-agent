// Audit Pass3 F1 (C01/C22/C28) — regression tests for the High
// fixes + key Mediums. Run:
//   npx tsx server/agent/__tests__/test-audit-pass3-f1.ts
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {
  SlidingWindowBuckets,
  checkTwoBucketSets,
  verifiedShareBucketKey,
  normalizeStaticSegment,
  apiGuardFamily,
  ReservationLedger,
  mintShareToken,
  verifyShareToken,
} from '../auditPass1Guards.ts';
import {
  attachUnknownUpgradeFallback,
  claimUpgradeSocket,
} from '../upgradeFallback.ts';
import { isArchiveExcludedPath, isSecretPath } from '../secretDenyList.ts';
import { projectDirStem } from '../sessionOwnership.ts';
import { projectDirStem as clientStem, sha256Hex } from '../../../src/lib/projectStem.ts';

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

const serverTs = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');

// --- C01-H1: unknown-path WS upgrade must not hang -------------------
await check('C01-H1 unknown upgrade destroyed, claimed path preserved', async () => {
  const server = http.createServer((_req, res) => { res.end('ok'); });
  server.on('upgrade', (req, socket) => {
    if (req.url === '/api/voice/live') {
      claimUpgradeSocket(socket as net.Socket);
      socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n');
      // keep open; test destroys client side
    }
  });
  attachUnknownUpgradeFallback(server);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as net.AddressInfo).port;
  const upgrade = (target: string): Promise<string> => new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    let data = '';
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`hang on ${target}`)); }, 3000);
    sock.on('data', (chunk) => {
      data += chunk.toString();
      if (data.includes('101')) { clearTimeout(timer); sock.destroy(); resolve(data); }
    });
    sock.on('close', () => { clearTimeout(timer); resolve(data); });
    sock.on('error', () => { clearTimeout(timer); resolve(data); });
  });
  try {
    const unknown = await upgrade('/nope/unknown');
    assert.ok(unknown.includes('404'), `unknown upgrade answered 404, got: ${unknown.slice(0, 60)}`);
    const known = await upgrade('/api/voice/live');
    assert.ok(known.includes('101'), 'claimed voice upgrade untouched by fallback');
  } finally {
    server.close();
  }
  assert.ok(serverTs.includes('attachUnknownUpgradeFallback(httpServer)'), 'fallback registered in server.ts');
});

// --- C01-H2/C28-H2: reservation leak --------------------------------
await check('C01-H2/C28-H2 ledger release idempotent + TTL reap', () => {
  const ledger = new ReservationLedger(1000);
  const id = ledger.reserve(new Map([['global', 100], ['owner:a', 100]]), 0);
  assert.strictEqual(ledger.total('global'), 100);
  assert.strictEqual(ledger.release(id), true);
  assert.strictEqual(ledger.release(id), false, 'second release no-op');
  assert.strictEqual(ledger.total('global'), 0);
  // Missed release is reaped after TTL.
  ledger.reserve(new Map([['global', 50]]), 0);
  assert.strictEqual(ledger.reap(500), 0);
  assert.strictEqual(ledger.reap(1500), 1);
  assert.strictEqual(ledger.total('global'), 0);
  // Source pin: write/edit release in finally.
  assert.ok(serverTs.includes('writeReservation.release(writeSucceeded)'), 'file-write finally release');
  assert.ok(serverTs.includes('editReservation.release(editSucceeded)'), 'file-edit finally release');
});

// --- C28-H1: share bucket rotation ----------------------------------
await check('C28-H1 fake share gets no share bucket; dot segments normalize', () => {
  const secret = 'test-secret-test-secret-test-secret-1234';
  const now = Date.now();
  const token = mintShareToken(secret, 'proj1', 60_000, now, 'legacy', 0);
  const verify = (segment: string, presented: string): boolean =>
    verifyShareToken(secret, segment, presented, now, 'legacy', 0);
  assert.strictEqual(verifiedShareBucketKey('/proj1/index.html', 'fake', 'ip1', verify), null);
  assert.strictEqual(verifiedShareBucketKey('/proj1/index.html', null, 'ip1', verify), null);
  assert.strictEqual(
    verifiedShareBucketKey('/proj1/index.html', token, 'ip1', verify),
    'share:proj1:ip1',
  );
  // Rotating segment with a token for proj1 does not mint a bucket.
  assert.strictEqual(verifiedShareBucketKey('/other/index.html', token, 'ip1', verify), null);
  // Dot-segment rotation keys the real segment.
  assert.strictEqual(normalizeStaticSegment('/random/../assets/bundle.js'), 'assets');
  assert.strictEqual(normalizeStaticSegment('/a/b/../../c/x.js'), 'c');
  assert.strictEqual(normalizeStaticSegment('/ProjCase/index.html'), 'ProjCase');
  // Dist egress is byte-budgeted (source pin).
  assert.ok(serverTs.includes('staticByteBudgetGuard'), 'dist byte budget mounted');
});

// --- C28-H3 / C01-M1: global ceiling commit order --------------------
await check('C28-H3 dual-refused requests do not consume the global bucket', () => {
  const global = new SlidingWindowBuckets();
  const dual = new SlidingWindowBuckets();
  const now = Date.now();
  // IP-A exhausts its dual bucket (max 2).
  for (let i = 0; i < 2; i += 1) {
    assert.ok(checkTwoBucketSets(global, ['g'], 3, dual, ['ip:a'], 2, 60_000, now).allowed);
  }
  // Further A requests refused by dual — global must not drain.
  for (let i = 0; i < 10; i += 1) {
    assert.ok(!checkTwoBucketSets(global, ['g'], 3, dual, ['ip:a'], 2, 60_000, now).allowed);
  }
  // IP-B still admitted (global has 1 left).
  assert.ok(checkTwoBucketSets(global, ['g'], 3, dual, ['ip:b'], 2, 60_000, now).allowed);
});

// --- C22-H1 / C01-M7: restore staging reservation --------------------
await check('C22-H1 restore reserves transient staging+snapshot bytes', () => {
  assert.ok(serverTs.includes('const transientBytes = liveBytes + Math.min(liveBytes, MAX_SESSION_PROJECT_BYTES)'),
    'restore-files transient reservation');
  assert.ok(serverTs.includes("transientBytes: Math.min(liveBytes, MAX_SESSION_PROJECT_BYTES) + versionBytes"),
    'version restore transient reservation');
  assert.ok(serverTs.includes('copyBudget.entries > 20_000'), 'copyTree entry cap');
  assert.ok(serverTs.includes('skippedCount'), 'symlink/special skips counted, not silent');
});

// --- Extras -----------------------------------------------------------
await check('C28-M8 heavy routes classified out of general bucket', () => {
  const cases: Array<[string, string, string]> = [
    ['/api/projects/x/versions/v1/restore', 'POST', 'writeFiles'],
    ['/api/projects/x/share-token', 'POST', 'heavy'],
    ['/api/projects/x/share-token/revoke', 'POST', 'heavy'],
    ['/api/router/keys', 'POST', 'heavy'],
    ['/api/secrets', 'GET', 'heavy'],
    ['/api/github/connect-pat', 'POST', 'authSignin'],
    ['/api/github/disconnect', 'POST', 'authSignin'],
    ['/api/projects/x/server-data', 'DELETE', 'writeFiles'],
    ['/api/voice/transcribe', 'POST', 'heavy'],
    ['/api/jobs', 'POST', 'heavy'],
    ['/api/deploy', 'POST', 'heavy'],
    ['/api/system-logs', 'GET', 'heavy'],
    ['/api/tools/file-read', 'POST', 'fileRead'],
    ['/api/gemini/chat', 'POST', 'chat'],
  ];
  for (const [url, method, family] of cases) {
    assert.strictEqual(apiGuardFamily(url, method), family, `${method} ${url}`);
  }
});

await check('C28-L3 sliding bucket head-index semantics preserved', () => {
  const buckets = new SlidingWindowBuckets();
  const t0 = 1_000_000;
  for (let i = 0; i < 5; i += 1) {
    assert.ok(buckets.check(['k'], 5, 1000, t0 + i).allowed);
  }
  assert.ok(!buckets.check(['k'], 5, 1000, t0 + 10).allowed);
  // After the window slides past the first hit, one slot frees.
  assert.ok(buckets.check(['k'], 5, 1000, t0 + 1000).allowed);
  assert.ok(!buckets.check(['k'], 5, 1000, t0 + 1000).allowed);
});

await check('C22-L4 secret-name gaps closed, lookalikes allowed', () => {
  for (const name of ['keys.json', 'api-keys.json', 'private.json', 'tokens.json',
    'passwords.txt', 'wallet.dat', 'cert.p8', 'vpn.ovpn', 'generated-index.json']) {
    assert.ok(isSecretPath(`projects/x/${name}`), name);
  }
  assert.ok(isArchiveExcludedPath('src/firebaseConfig.js'));
  assert.ok(isArchiveExcludedPath('src/firebase/index.ts'));
  assert.ok(!isArchiveExcludedPath('src/firebaseApp.ts'));
});

await check('C22-M9 client stem equals server stem', () => {
  assert.strictEqual(sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  for (const id of ['abc', 'a.b', 'a/b', 'x'.repeat(100), 'বাংলা-আইডি', '', '..', 'a b c']) {
    assert.strictEqual(clientStem(id), projectDirStem(id), id);
  }
});

console.log(`\n${checks - failures.length}/${checks} checks passed`);
if (failures.length > 0) {
  console.error(failures.join('\n'));
  process.exit(1);
}
