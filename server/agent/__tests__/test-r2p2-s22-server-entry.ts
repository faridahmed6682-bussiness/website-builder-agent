// R2P2 slice 22 — server entry fixes (M5 excluded: owned by slice 07).
//   M1 send-webhook owner-gated + shared fetch throttle.
//   M2 voice transcribe/speak share a 20/min throttle.
//   M3 analyze-project/debug-analyze judge canonical paths, skip
//      symlinks, cap reads at 1 MB, analyze is exec-throttled.
//   M4 connect-pat/verify-token share the key-test 10/min bucket.
//   L1 grep pattern passed via -e (never parsed as options).
//   L2 glob/grep/git-status/git-diff in exec bucket; deploy/backup 5/min.
//   L3 throttles check pairing AND ip buckets (rotation does not reset).
//   L4 live-stream slot released only by the request that acquired it
//      (source pin — needs a live worker session to drive over HTTP).
//   L5 createVersion removes the snapshot dir when the copy fails.
//   L6 restoreVersion recreates a missing live project dir.
//   L7 clawhip owner-gated; invalid string metadata is not a 500.
// Boots the real server in an isolated tmp cwd (same shape as the
// R2P1-S22 test); versions checks run in a tsx child against a tmp cwd.
// Distinct X-Forwarded-For IPs per scenario isolate the ip buckets
// (the app trusts one proxy hop, so req.ip is the forwarded address).
// Run: npx tsx server/agent/__tests__/test-r2p2-s22-server-entry.ts
import assert from 'node:assert';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
// B24-L1: this file simulates client IPs via X-Forwarded-For; the
// runner no longer forces TRUST_PROXY for every test.
process.env.TRUST_PROXY = '1';

const OWNER_A = 'a'.repeat(32);
const OWNER_B = 'b'.repeat(32);
const NON_OWNER_C = 'c'.repeat(32);
const BOOT_TIMEOUT_MS = 150_000;

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try { await fn(); } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Probe { status: number; retryAfter: string | null; body: unknown }

/** OS-assigned free port via listen(0) (R2-P3-S29-L2): no random
 * range, so no collision with a stale/other test server. */
async function pickFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const freePort = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => (freePort > 0 ? resolve(freePort) : reject(new Error('could not pick a free port'))));
    });
  });
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2p2-s22-'));
  const dataDir = path.join(tmpDir, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  const now = Date.now();
  await fs.writeFile(path.join(dataDir, 'pairings.json'), JSON.stringify({
    [OWNER_A]: { createdAt: now, lastSeenAt: now, isOwner: true },
    [OWNER_B]: { createdAt: now, lastSeenAt: now, isOwner: true },
    [NON_OWNER_C]: { createdAt: now, lastSeenAt: now },
  }), 'utf-8');
  await fs.writeFile(path.join(dataDir, 'session-owners.json'), JSON.stringify({
    sessA: { owner: NON_OWNER_C, createdAt: now },
    sessB: { owner: OWNER_A, createdAt: now },
    sessGrep: { owner: OWNER_A, createdAt: now },
  }), 'utf-8');
  // M3 fixtures: C's project with a small file, a >1 MB file, and a
  // symlink into A's project (must never be read through analyze/debug).
  const sessA = path.join(tmpDir, 'projects', 'sessA');
  const sessB = path.join(tmpDir, 'projects', 'sessB');
  const sessGrep = path.join(tmpDir, 'projects', 'sessGrep');
  await fs.mkdir(sessA, { recursive: true });
  await fs.mkdir(sessB, { recursive: true });
  await fs.mkdir(sessGrep, { recursive: true });
  await fs.writeFile(path.join(sessA, 'index.html'), '<h1>mine</h1>\n', 'utf-8');
  await fs.writeFile(path.join(sessA, 'big.ts'), `// ${'x'.repeat(1024 * 1024 + 100)}\n`, 'utf-8');
  await fs.writeFile(path.join(sessB, 'secret.ts'), 'export const s = "FOREIGN-SECRET-MARKER";\n', 'utf-8');
  await fs.symlink(path.join(sessB, 'secret.ts'), path.join(sessA, 'leak.ts'));
  await fs.writeFile(path.join(sessGrep, 'a.ts'), 'hello world\nsecond line\n', 'utf-8');

  // R2-P3-S29-L2: ask the OS for a free port (listen(0)) instead of a
  // random one with no collision retry — a collision used to read as
  // "server did not come up" (or, worse, probe a stale server).
  const port = await pickFreePort();
  const base = `http://127.0.0.1:${String(port)}`;
  let child: ChildProcess | null = null;
  const childLog: string[] = [];
  try {
    const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
    child = spawn(tsxBin, [path.join(repoRoot, 'server.ts')], {
      cwd: tmpDir,
      env: {
        ...process.env, PORT: String(port),
        GEMINI_API_KEYS: '', GEMINI_API_KEY: '', GROQ_API_KEYS: '', GROQ_API_KEY: '',
        OPENROUTER_API_KEY: '', FIREBASE_SERVICE_ACCOUNT_JSON: '', AGENT_FIRESTORE_UID: '',
        KEY_POOL_ENCRYPTION_KEY: 'aa'.repeat(32),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d: Buffer) => { for (const l of d.toString('utf-8').split('\n')) if (l.trim()) childLog.push(l); });
    child.stderr?.on('data', (d: Buffer) => { for (const l of d.toString('utf-8').split('\n')) if (l.trim()) childLog.push(l); });

    const post = async (urlPath: string, pairingId: string | null, ip: string, body: unknown): Promise<Probe> => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Forwarded-For': ip };
      if (pairingId) headers.Cookie = `nexus_pair_id=${pairingId}`;
      const res = await fetch(`${base}${urlPath}`, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.json().catch(() => null) };
    };
    const get = async (urlPath: string, pairingId: string | null, ip: string): Promise<Probe> => {
      const headers: Record<string, string> = { 'X-Forwarded-For': ip };
      if (pairingId) headers.Cookie = `nexus_pair_id=${pairingId}`;
      const res = await fetch(`${base}${urlPath}`, { headers });
      const text = await res.text().catch(() => '');
      let body: unknown = null;
      try { body = JSON.parse(text) as unknown; } catch { body = text; }
      return { status: res.status, retryAfter: res.headers.get('retry-after'), body };
    };

    let booted = false;
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try { if ((await get('/api/health', null, '198.51.100.1')).status === 200) { booted = true; break; } } catch { /* not up yet */ }
      if (child.exitCode !== null) break;
      await sleep(500);
    }
    await check('boot: server starts', () => {
      assert.equal(booted, true, `no boot (exit=${String(child?.exitCode)}):\n${childLog.slice(-25).join('\n')}`);
    });

    if (booted) {
      // Prove we are talking to OUR server with OUR seeded registry
      // (a stale server on this port would not know these pairings) —
      // restored guard (R2-P3-S29-L2), same shape as r2p1-s22.
      await check('boot: seeded owner pairing is recognised (guards against a stale server on this port)', async () => {
        const res = await fetch(`${base}/api/auth/me`, { headers: { Cookie: `nexus_pair_id=${OWNER_A}` } });
        const body = (await res.json().catch(() => null)) as { pairingId?: unknown; isOwner?: unknown } | null;
        assert.equal(res.status, 200);
        assert.equal(body?.pairingId, OWNER_A);
        assert.equal(body?.isOwner, true);
      });

      // --- M1: send-webhook owner gate + fetch throttle -------------
      await check('m1: send-webhook non-owner 403, anonymous 403', async () => {
        assert.equal((await post('/api/tools/send-webhook', NON_OWNER_C, '198.51.100.2', { webhookUrl: 'http://127.0.0.1:9/x', message: 'hi' })).status, 403);
        assert.equal((await post('/api/tools/send-webhook', null, '198.51.100.2', { webhookUrl: 'http://127.0.0.1:9/x', message: 'hi' })).status, 403);
      });
      await check('m1: owner send-webhook loop hits shared fetch 429 at 21', async () => {
        for (let i = 0; i < 20; i += 1) {
          const r = await post('/api/tools/send-webhook', OWNER_A, '198.51.100.3', { webhookUrl: 'http://127.0.0.1:9/x', message: 'hi' });
          assert.equal(r.status, 400, `webhook probe ${String(i + 1)} got ${String(r.status)} (SSRF refusal expected)`);
        }
        assert.equal((await post('/api/tools/send-webhook', OWNER_A, '198.51.100.3', { webhookUrl: 'http://127.0.0.1:9/x', message: 'hi' })).status, 429);
      });

      // --- L3: pairing rotation from same IP does not reset --------
      await check('l3: fresh pairing from same IP uses the 6x ip cap; different IP is not throttled', async () => {
        // Pass1 A28: IP half is max*6 (CGNAT), pairing half stays 20.
        assert.equal((await post('/api/tools/web-fetch', OWNER_B, '198.51.100.3', { url: 'http://127.0.0.1:9/x' })).status, 400,
          'same-IP neighbour must not be throttled by one pairing burst');
        assert.equal((await post('/api/tools/web-fetch', OWNER_B, '198.51.100.4', { url: 'http://127.0.0.1:9/x' })).status, 400,
          'a different IP must not be throttled by another IP burst');
      });

      // --- M2: voice throttle (shared speak+transcribe) -------------
      await check('m2: voice speak loop 429s at 21 and transcribe shares the bucket', async () => {
        for (let i = 0; i < 20; i += 1) {
          const r = await post('/api/voice/speak', OWNER_A, '198.51.100.5', {});
          assert.equal(r.status, 400, `speak probe ${String(i + 1)} got ${String(r.status)}`);
        }
        assert.equal((await post('/api/voice/speak', OWNER_A, '198.51.100.5', {})).status, 429);
        const res = await fetch(`${base}/api/voice/transcribe`, {
          method: 'POST',
          headers: { 'Content-Type': 'audio/webm', Cookie: `nexus_pair_id=${OWNER_A}`, 'X-Forwarded-For': '198.51.100.5' },
          body: Buffer.from('fake-audio'),
        });
        await res.text().catch(() => undefined);
        assert.equal(res.status, 429, `transcribe after speak burst got ${String(res.status)}`);
      });

      // --- M3: analyze symlink/oversize + debug canonical -----------
      await check('m3: analyze-project returns only own small file (no symlink target, no >1MB)', async () => {
        const r = await post('/api/tools/analyze-project', NON_OWNER_C, '198.51.100.6', { sessionId: 'sessA' });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        const files = (r.body as { files?: Array<{ path: string; content: string }> }).files ?? [];
        assert.deepEqual(files.map((f) => f.path), ['projects/sessA/index.html'], JSON.stringify(files.map((f) => f.path)));
        assert.ok(!JSON.stringify(r.body).includes('FOREIGN-SECRET-MARKER'));
      });
      await check('m3: debug-analyze refuses symlink into foreign project', async () => {
        const r = await post('/api/tools/debug-analyze', NON_OWNER_C, '198.51.100.7', { targetFile: 'projects/sessA/leak.ts', errorMessage: 'boom' });
        assert.equal(r.status, 403, `got ${String(r.status)}: ${JSON.stringify(r.body).slice(0, 300)}`);
      });

      // --- M4: connect-pat/verify-token in key-test bucket ----------
      await check('m4: connect-pat and verify-token 429 once key-test bucket is spent', async () => {
        for (let i = 0; i < 10; i += 1) {
          const r = await post('/api/secrets/test-key', OWNER_B, '198.51.100.8', { provider: 'no-such-provider', apiKey: 'x' });
          assert.notEqual(r.status, 429, `test-key probe ${String(i + 1)} throttled early`);
        }
        const pat = await post('/api/github/connect-pat', OWNER_B, '198.51.100.8', { token: 'ghp_fakefakefake' });
        assert.equal(pat.status, 429, `connect-pat got ${String(pat.status)}`);
        assert.ok(pat.retryAfter !== null, 'connect-pat 429 missing Retry-After');
        const verify = await post('/api/github/verify-token', OWNER_B, '198.51.100.8', { token: 'ghp_fakefakefake' });
        assert.equal(verify.status, 429, `verify-token got ${String(verify.status)}`);
      });

      // --- L1: grep pattern is not an option -------------------------
      await check('l1: grep pattern -v is searched literally, hello still found', async () => {
        const inv = await post('/api/tools/grep', OWNER_A, '198.51.100.9', { pattern: '-v', searchPath: 'projects/sessGrep' });
        assert.equal(inv.status, 200, JSON.stringify(inv.body));
        assert.deepEqual((inv.body as { matches?: unknown[] }).matches, [], `-v inverted the search: ${JSON.stringify(inv.body)}`);
        const hit = await post('/api/tools/grep', OWNER_A, '198.51.100.9', { pattern: 'hello', searchPath: 'projects/sessGrep' });
        assert.equal(hit.status, 200);
        assert.ok(((hit.body as { matches?: string[] }).matches ?? []).some((m) => m.includes('hello')));
      });

      // --- L2: exec bucket covers glob/grep/git-*; deploy/backup 5 --
      await check('l2: glob burst exhausts exec bucket for grep/git-status/git-diff', async () => {
        for (let i = 0; i < 10; i += 1) {
          const r = await post('/api/tools/glob', OWNER_B, '198.51.100.10', { pattern: '*.html' });
          assert.equal(r.status, 200, `glob probe ${String(i + 1)} got ${String(r.status)}`);
        }
        assert.equal((await post('/api/tools/glob', OWNER_B, '198.51.100.10', { pattern: '*.html' })).status, 429);
        assert.equal((await post('/api/tools/grep', OWNER_B, '198.51.100.10', { pattern: 'hello', searchPath: 'projects/sessGrep' })).status, 429);
        assert.equal((await post('/api/tools/git-status', OWNER_B, '198.51.100.10', {})).status, 429);
        assert.equal((await post('/api/tools/git-diff', OWNER_B, '198.51.100.10', {})).status, 429);
      });
      await check('l2: backup 429s at 6th in a minute', async () => {
        for (let i = 0; i < 5; i += 1) {
          assert.equal((await get('/api/backup', OWNER_A, '198.51.100.11')).status, 200, `backup ${String(i + 1)}`);
        }
        assert.equal((await get('/api/backup', OWNER_A, '198.51.100.11')).status, 429);
      });
      await check('l2: deploy 429s at 6th in a minute', async () => {
        for (let i = 0; i < 5; i += 1) {
          const r = await post('/api/deploy', OWNER_A, '198.51.100.12', { repo: `probe-repo-${String(i)}` });
          assert.equal(r.status, 202, `deploy ${String(i + 1)} got ${String(r.status)}: ${JSON.stringify(r.body)}`);
        }
        assert.equal((await post('/api/deploy', OWNER_A, '198.51.100.12', { repo: 'probe-repo-6' })).status, 429);
      });

      // --- L7: clawhip owner gate + metadata guard -------------------
      await check('l7: clawhip non-owner 403 on list/emit/clear; owner invalid metadata not 500', async () => {
        assert.equal((await get('/api/tools/clawhip?action=list', NON_OWNER_C, '198.51.100.13')).status, 403);
        assert.equal((await post('/api/tools/clawhip', NON_OWNER_C, '198.51.100.13', { action: 'clear' })).status, 403);
        const emit = await post('/api/tools/clawhip', OWNER_A, '198.51.100.13', { action: 'emit', eventType: 'test', message: 's22-marker', metadata: 'not-json{' });
        assert.equal(emit.status, 200, `emit got ${String(emit.status)}: ${JSON.stringify(emit.body)}`);
        const list = await get('/api/tools/clawhip?action=list', OWNER_A, '198.51.100.13');
        assert.equal(list.status, 200);
        assert.ok(JSON.stringify(list.body).includes('s22-marker'));
      });
    }
  } finally {
    if (child) {
      child.kill('SIGTERM');
      const killDeadline = Date.now() + 10_000;
      while (child.exitCode === null && Date.now() < killDeadline) await sleep(200);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // --- L4 source pin --------------------------------------------------
  await check('l4: stream slot release is guarded by an acquired flag', async () => {
    const src = await fs.readFile(path.join(repoRoot, 'server.ts'), 'utf-8');
    const start = src.indexOf("app.get('/api/browser/live/stream'");
    assert.ok(start >= 0);
    const handler = src.slice(start, src.indexOf('// --- Google sign-in cookies', start));
    assert.ok(/let slotAcquired = false/.test(handler), 'no slotAcquired flag in stream handler');
    assert.ok(handler.includes('if (slotAcquired) releaseLiveStreamSlot'), 'release not guarded by slotAcquired');
    assert.ok(!/streamState\.closed = true; releaseLiveStreamSlot/.test(handler),
      'pre-acquire close handler still releases unconditionally');
  });

  // --- L5/L6 versions unit (child, tmp cwd) ---------------------------
  await check('l5+l6: copy failure leaves no orphan; restore recreates missing project', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2p2-s22-ver-'));
    try {
      const versionsAbs = path.join(repoRoot, 'server', 'agent', 'versions.ts').replace(/\\/g, '/');
      const code = [
        `import('${versionsAbs}').then(async (m) => {`,
        `  const fsp = await import('node:fs/promises');`,
        `  const path = await import('node:path');`,
        // L6: snapshot, delete live dir, restore.
        `  await fsp.mkdir('projects/sessL6', { recursive: true });`,
        `  await fsp.writeFile('projects/sessL6/index.html', '<h1>back</h1>');`,
        `  const v = await m.createVersion('sessL6', 'snap');`,
        `  console.log('CREATED ' + String(!!v));`,
        `  await fsp.rm('projects/sessL6', { recursive: true, force: true });`,
        `  try { const r = await m.restoreVersion('sessL6', v.id); console.log('RESTORED ' + String(!!r)); }`,
        `  catch (e) { console.log('RESTORE-THREW ' + (e && e.message)); }`,
        `  console.log('CONTENT ' + await fsp.readFile('projects/sessL6/index.html', 'utf-8').catch(() => 'MISSING'));`,
        // L5: unreadable file makes the copy fail; no orphan dir may remain.
        `  await fsp.mkdir('projects/sessL5', { recursive: true });`,
        `  await fsp.writeFile('projects/sessL5/a.txt', 'hello');`,
        `  await fsp.writeFile('projects/sessL5/locked.txt', 'secret-ish');`,
        `  await fsp.chmod('projects/sessL5/locked.txt', 0o000);`,
        `  const v5 = await m.createVersion('sessL5', 'snap');`,
        `  console.log('L5RESULT ' + String(v5));`,
        `  await fsp.chmod('projects/sessL5/locked.txt', 0o644).catch(() => {});`,
        `  const orphans = await fsp.readdir('data/versions/sessL5').catch(() => []);`,
        `  console.log('ORPHANS ' + String(orphans.length) + ' ' + orphans.join(','));`,
        `}).catch((e) => { console.error(e); process.exit(1); });`,
      ].join('\n');
      const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
      const run = spawnSync(tsxBin, ['-e', code], { cwd: dir, encoding: 'utf-8', timeout: 120_000 });
      const out = `${run.stdout || ''}\n${run.stderr || ''}`;
      assert.equal(run.status, 0, out);
      assert.ok(out.includes('CREATED true'), out);
      assert.ok(out.includes('RESTORED true'), out);
      assert.ok(out.includes('CONTENT <h1>back</h1>'), out);
      assert.ok(out.includes('ORPHANS 0'), out);
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  if (failures.length > 0) {
    console.error(`\ntest-r2p2-s22-server-entry: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-r2p2-s22-server-entry: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
