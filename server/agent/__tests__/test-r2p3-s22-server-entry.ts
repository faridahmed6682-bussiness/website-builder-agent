// R2P3 slice 22 — server entry fixes.
//   M1 /projects ownership judged on the CANONICAL segment (symlink
//      into a foreign project / own secret file / symlinked index).
//   M2 GET /api/firebase/rules canonical-confined + 256 KB cap;
//      firebase/status existence checks canonical-confined too.
//   M3 createVersion per-snapshot file/byte budget (child, tmp cwd).
//   L1 github status/connection + deploy status share a 20/min bucket.
//   L2 both project ZIP downloads share a 5/min heavy bucket.
//   L3 files/list + projects/:id/files entry budget + 20/min bucket.
//   L4 debug-analyze preview refuses >1 MB files instead of buffering.
//   L5 git-status/git-diff explicit maxBuffer + truncated scoped output.
// Boots the real server in an isolated tmp cwd (same shape as the
// R2P2-S22 test). Distinct pairings/IPs per throttle scenario isolate
// the dual pairing+ip buckets.
// Run: npx tsx server/agent/__tests__/test-r2p3-s22-server-entry.ts
import assert from 'node:assert';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// B24-L1: this file simulates client IPs via X-Forwarded-For; the
// runner no longer forces TRUST_PROXY for every test.
process.env.TRUST_PROXY = '1';

const OWNER_A = 'a'.repeat(32);
const NON_OWNER_C = 'c'.repeat(32);
const PAIR_D = 'd'.repeat(32);
const PAIR_E = 'e'.repeat(32);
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

interface Probe { status: number; retryAfter: string | null; truncated: string | null; body: unknown }

async function main(): Promise<void> {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2p3-s22-'));
  const dataDir = path.join(tmpDir, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  const now = Date.now();
  await fs.writeFile(path.join(dataDir, 'pairings.json'), JSON.stringify({
    [OWNER_A]: { createdAt: now, lastSeenAt: now, isOwner: true },
    [NON_OWNER_C]: { createdAt: now, lastSeenAt: now },
    [PAIR_D]: { createdAt: now, lastSeenAt: now },
    [PAIR_E]: { createdAt: now, lastSeenAt: now },
  }), 'utf-8');
  await fs.writeFile(path.join(dataDir, 'session-owners.json'), JSON.stringify({
    sessA: { owner: NON_OWNER_C, createdAt: now },
    sessB: { owner: OWNER_A, createdAt: now },
    sessC: { owner: NON_OWNER_C, createdAt: now },
    sessBig: { owner: PAIR_E, createdAt: now },
  }), 'utf-8');
  await fs.writeFile(path.join(dataDir, 'router-keys.json'), '{"k":"RULES-SECRET-MARKER"}', 'utf-8');

  const sessA = path.join(tmpDir, 'projects', 'sessA');
  const sessB = path.join(tmpDir, 'projects', 'sessB');
  const sessC = path.join(tmpDir, 'projects', 'sessC');
  const sessBig = path.join(tmpDir, 'projects', 'sessBig');
  for (const d of [sessA, sessB, sessC, sessBig]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile(path.join(sessA, 'index.html'), '<h1>mine</h1>\n', 'utf-8');
  await fs.writeFile(path.join(sessB, 'index.html'), '<h1>FOREIGN-MARKER</h1>\n', 'utf-8');
  await fs.symlink(path.join(sessB, 'index.html'), path.join(sessA, 'leak.html'));
  await fs.writeFile(path.join(sessA, '.env'), 'KEY=ENV-SECRET-MARKER\n', 'utf-8');
  await fs.symlink(path.join(sessA, '.env'), path.join(sessA, 'envlink.html'));
  await fs.symlink(path.join(sessB, 'index.html'), path.join(sessC, 'index.html'));
  await fs.symlink(path.join(dataDir, 'router-keys.json'), path.join(sessA, 'firestore.rules'));
  await fs.writeFile(path.join(sessA, 'big.txt'), `first line\n${'y'.repeat(1024 * 1024 + 100)}\n`, 'utf-8');
  // L3: >5,000 entries, all binary-skipped so the collected-file caps
  // never trip — only an entry budget can stop this walk.
  for (let start = 0; start < 5100; start += 300) {
    await Promise.all(Array.from({ length: Math.min(300, 5100 - start) }, (_, i) =>
      fs.writeFile(path.join(sessBig, `f${String(start + i)}.png`), 'x', 'utf-8')));
  }
  // L5: a git repo whose working-tree diff is >1 MB (Node's default
  // exec maxBuffer) but <10 MB.
  const git = (args: string[]): void => {
    const r = spawnSync('git', args, { cwd: tmpDir, encoding: 'utf-8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr || ''}`);
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'probe@example.invalid']);
  git(['config', 'user.name', 'Probe']);
  await fs.writeFile(path.join(tmpDir, 'tracked.txt'), 'small\n', 'utf-8');
  git(['add', 'tracked.txt']);
  git(['commit', '-qm', 'init']);
  await fs.writeFile(path.join(tmpDir, 'tracked.txt'), `${'z'.repeat(2 * 1024 * 1024)}\n`, 'utf-8');

  const port = 49152 + Math.floor(Math.random() * 16000);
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
        OPENROUTER_API_KEY: '', OPENROUTER_API_KEYS: '',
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
      return { status: res.status, retryAfter: res.headers.get('retry-after'), truncated: res.headers.get('x-file-list-truncated'), body: await res.json().catch(() => null) };
    };
    const get = async (urlPath: string, pairingId: string | null, ip: string): Promise<Probe> => {
      const headers: Record<string, string> = { 'X-Forwarded-For': ip };
      if (pairingId) headers.Cookie = `nexus_pair_id=${pairingId}`;
      const res = await fetch(`${base}${urlPath}`, { headers });
      const text = await res.text().catch(() => '');
      let body: unknown = null;
      try { body = JSON.parse(text) as unknown; } catch { body = text; }
      return { status: res.status, retryAfter: res.headers.get('retry-after'), truncated: res.headers.get('x-file-list-truncated'), body };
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
      // --- M1: canonical ownership on /projects ---------------------
      await check('m1: own file served; symlink to foreign project refused', async () => {
        const own = await get('/projects/sessA/index.html', NON_OWNER_C, '198.51.100.2');
        assert.equal(own.status, 200, `own index got ${String(own.status)}`);
        assert.ok(String(own.body).includes('mine'));
        const leak = await get('/projects/sessA/leak.html', NON_OWNER_C, '198.51.100.2');
        assert.equal(leak.status, 403, `symlink leak got ${String(leak.status)}`);
        assert.ok(!String(leak.body).includes('FOREIGN-MARKER'));
      });
      await check('m1: symlink to own .env refused; symlinked index.html refused', async () => {
        const env = await get('/projects/sessA/envlink.html', NON_OWNER_C, '198.51.100.2');
        assert.equal(env.status, 403, `env symlink got ${String(env.status)}`);
        assert.ok(!String(env.body).includes('ENV-SECRET-MARKER'));
        const idx = await get('/projects/sessC/', NON_OWNER_C, '198.51.100.2');
        assert.equal(idx.status, 403, `symlinked index got ${String(idx.status)}`);
        assert.ok(!String(idx.body).includes('FOREIGN-MARKER'));
      });

      // --- M2: firebase rules canonical confinement + cap -----------
      await check('m2: symlinked firestore.rules returns template, never target', async () => {
        const r = await get('/api/firebase/rules?sessionId=sessA', NON_OWNER_C, '198.51.100.3');
        assert.equal(r.status, 200);
        assert.ok(!JSON.stringify(r.body).includes('RULES-SECRET-MARKER'), JSON.stringify(r.body).slice(0, 200));
        const st = await get('/api/firebase/status?sessionId=sessA', NON_OWNER_C, '198.51.100.3');
        assert.equal((st.body as { hasRules?: unknown }).hasRules, false, 'status followed the symlink');
      });
      await check('m2: real rules returned; oversized rules not buffered whole', async () => {
        await fs.rm(path.join(sessA, 'firestore.rules'));
        await fs.writeFile(path.join(sessA, 'firestore.rules'), 'rules_version = \'2\'; // REAL-RULES\n', 'utf-8');
        const r = await get('/api/firebase/rules?sessionId=sessA', NON_OWNER_C, '198.51.100.3');
        assert.ok(JSON.stringify(r.body).includes('REAL-RULES'));
        const st = await get('/api/firebase/status?sessionId=sessA', NON_OWNER_C, '198.51.100.3');
        assert.equal((st.body as { hasRules?: unknown }).hasRules, true);
        await fs.writeFile(path.join(sessA, 'firestore.rules'), `// BIG-RULES-MARKER ${'r'.repeat(300 * 1024)}\n`, 'utf-8');
        const big = await get('/api/firebase/rules?sessionId=sessA', NON_OWNER_C, '198.51.100.3');
        assert.ok(!JSON.stringify(big.body).includes('BIG-RULES-MARKER'), 'oversized rules returned whole');
      });

      // --- L1: github status/connection/deploy-status bucket --------
      await check('l1: github status loop 429s at 21; connection+deploy-status share bucket', async () => {
        for (let i = 0; i < 20; i += 1) {
          const r = await get('/api/github/status', PAIR_D, '198.51.100.4');
          assert.equal(r.status, 200, `status probe ${String(i + 1)} got ${String(r.status)}`);
        }
        const over = await get('/api/github/status', PAIR_D, '198.51.100.4');
        assert.equal(over.status, 429, `status 21st got ${String(over.status)}`);
        assert.ok(over.retryAfter !== null, 'missing Retry-After');
        assert.equal((await get('/api/github/connection', PAIR_D, '198.51.100.4')).status, 429);
        assert.equal((await get('/api/deploy/status', PAIR_D, '198.51.100.4')).status, 429);
      });

      // --- L2: download heavy bucket --------------------------------
      await check('l2: project download 429s at 6th; both download routes share bucket', async () => {
        for (let i = 0; i < 5; i += 1) {
          const r = await get('/api/projects/sessB/download', OWNER_A, '198.51.100.5');
          assert.equal(r.status, 200, `download ${String(i + 1)} got ${String(r.status)}`);
        }
        assert.equal((await get('/api/projects/sessB/download', OWNER_A, '198.51.100.5')).status, 429);
        assert.equal((await get('/api/project/download?sessionId=sessB', OWNER_A, '198.51.100.5')).status, 429);
      });

      // --- L3: entry budgets + file-list bucket ---------------------
      await check('l3: projects/:id/files walk stops at entry budget (truncated)', async () => {
        const r = await get('/api/projects/sessBig/files', PAIR_E, '198.51.100.6');
        assert.equal(r.status, 200);
        assert.equal((r.body as { truncated?: unknown }).truncated, true, 'entry budget never tripped');
      });
      await check('l3: files/list walk stops at entry budget (truncated signal)', async () => {
        const r = await get('/api/files/list?sessionId=sessBig', PAIR_E, '198.51.100.6');
        assert.equal(r.status, 200);
        assert.equal(r.truncated, 'true', 'no truncated signal on files/list');
        const nodes = r.body as Array<{ truncated?: unknown; children?: unknown[] }>;
        assert.equal(nodes[0]?.truncated, true);
        assert.ok((nodes[0]?.children?.length ?? 99999) <= 5000, 'unbounded children returned');
      });
      await check('l3: file-list loop 429s at 21; both list routes share bucket', async () => {
        for (let i = 0; i < 20; i += 1) {
          const r = await get('/api/projects/sessA/files', NON_OWNER_C, '198.51.100.7');
          assert.equal(r.status, 200, `files probe ${String(i + 1)} got ${String(r.status)}`);
        }
        assert.equal((await get('/api/projects/sessA/files', NON_OWNER_C, '198.51.100.7')).status, 429);
        assert.equal((await get('/api/files/list?sessionId=sessA', NON_OWNER_C, '198.51.100.7')).status, 429);
      });

      // --- L4: debug preview size cap -------------------------------
      await check('l4: debug-analyze preview skips >1MB file instead of buffering it', async () => {
        const r = await post('/api/tools/debug-analyze', NON_OWNER_C, '198.51.100.8',
          { targetFile: 'projects/sessA/big.txt', errorMessage: 'boom' });
        assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
        const preview = String((r.body as { filePreview?: unknown }).filePreview ?? '');
        assert.ok(/too large/i.test(preview), `preview was: ${preview.slice(0, 120)}`);
        assert.ok(preview.length < 1000, `preview length ${String(preview.length)}`);
      });

      // --- L5: git diff over 1 MB -----------------------------------
      await check('l5: git-diff over 1MB returns scoped truncated output, not 500', async () => {
        const r = await post('/api/tools/git-diff', OWNER_A, '198.51.100.9', {});
        assert.equal(r.status, 200, `git-diff got ${String(r.status)}: ${JSON.stringify(r.body).slice(0, 200)}`);
        const diff = String((r.body as { diff?: unknown }).diff ?? '');
        assert.ok(/truncated/i.test(diff), 'no truncation note');
        assert.ok(diff.length < 400_000, `diff length ${String(diff.length)}`);
        const st = await post('/api/tools/git-status', OWNER_A, '198.51.100.9', {});
        assert.equal(st.status, 200, `git-status got ${String(st.status)}`);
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

  // --- L5 source pin: explicit maxBuffer on all three git execs -----
  await check('l5: git branch/status/diff execs carry explicit maxBuffer', async () => {
    const src = await fs.readFile(path.join(repoRoot, 'server.ts'), 'utf-8');
    for (const marker of ["'git branch --show-current", "'git status -s", "'git diff ||"]) {
      const at = src.indexOf(marker);
      assert.ok(at >= 0, `missing ${marker}`);
      assert.ok(src.slice(at, at + 220).includes('maxBuffer'), `${marker} has no maxBuffer`);
    }
  });

  // --- M3 versions budget (child, tmp cwd) --------------------------
  await check('m3: createVersion refuses over-budget snapshot, small one still works', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2p3-s22-ver-'));
    try {
      const versionsAbs = path.join(repoRoot, 'server', 'agent', 'versions.ts').replace(/\\/g, '/');
      const code = [
        `import('${versionsAbs}').then(async (m) => {`,
        `  const fsp = await import('node:fs/promises');`,
        `  console.log('CAPS ' + String(m.MAX_SNAPSHOT_FILES) + ' ' + String(m.MAX_SNAPSHOT_BYTES));`,
        // 51 sparse 10 MB files = 510 MB logical, over the byte budget.
        `  await fsp.mkdir('projects/sessHuge', { recursive: true });`,
        `  for (let i = 0; i < 51; i += 1) {`,
        `    const p = 'projects/sessHuge/f' + String(i) + '.bin';`,
        `    await fsp.writeFile(p, '');`,
        `    await fsp.truncate(p, 10 * 1024 * 1024);`,
        `  }`,
        `  const v = await m.createVersion('sessHuge', 'snap');`,
        `  console.log('HUGE ' + String(v));`,
        `  const dirs = await fsp.readdir('data/versions/sessHuge').catch(() => []);`,
        `  console.log('HUGE-DIRS ' + String(dirs.length));`,
        `  await fsp.mkdir('projects/sessSmall', { recursive: true });`,
        `  await fsp.writeFile('projects/sessSmall/index.html', '<h1>ok</h1>');`,
        `  const vs = await m.createVersion('sessSmall', 'snap');`,
        `  console.log('SMALL ' + String(!!vs));`,
        `}).catch((e) => { console.error(e); process.exit(1); });`,
      ].join('\n');
      const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
      const run = spawnSync(tsxBin, ['-e', code], { cwd: dir, encoding: 'utf-8', timeout: 120_000 });
      const out = `${run.stdout || ''}\n${run.stderr || ''}`;
      assert.equal(run.status, 0, out);
      assert.ok(/CAPS \d+ \d+/.test(out), out);
      assert.ok(out.includes('HUGE null'), out);
      assert.ok(out.includes('HUGE-DIRS 0'), out);
      assert.ok(out.includes('SMALL true'), out);
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  if (failures.length > 0) {
    console.error(`\ntest-r2p3-s22-server-entry: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-r2p3-s22-server-entry: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
