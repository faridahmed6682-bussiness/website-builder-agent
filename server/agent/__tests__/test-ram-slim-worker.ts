// RAM two-service slim worker entry (P07 §6).
//
// Run: npx tsx server/agent/__tests__/test-ram-slim-worker.ts
// Exit 0 on pass, non-zero on failure. Dummy secret only.
//
// Builds the slim pair (server/workerMain.ts supervisor ->
// dist-server/worker.js, server/workerAppMain.ts app ->
// dist-server/worker-app.js) with the same esbuild flags as
// build:server into a temp dir and pins: bundle size ceilings,
// supervisor bare (no externals at all), app externals
// allowlist/denylist (the RSS win is the import graph —
// vite/ts-morph/genai/ws/dotenv/adm-zip must never creep back),
// boot surface (health role=worker, / 404,
// verify 401 without secret, close 200 wired not 501,
// executors=wired log), SERVICE_ROLE=api refusal, bootstrap secret
// scrub (child /proc environ must not contain the secret), and a
// loose RSS tripwire. VM RSS != Render RSS: regression gate only.

delete process.env.WORKER_URL;
delete process.env.WORKER_SHARED_SECRET;
delete process.env.SERVICE_ROLE;

import assert from 'node:assert';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SECRET = 'dummy-worker-secret-for-slim-test-0123456789';

let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`FAIL - ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ram-slim-worker-'));
// The app bundle keeps its externals (firebase-admin/express/
// octokit/MCP SDK — --packages=external, same as build:server),
// and Node resolves them by walking up from the bundle file. A
// bundle under os.tmpdir() has no node_modules ancestor (CI
// /tmp), so boot died on ERR_MODULE_NOT_FOUND. Symlink the
// repo node_modules into the bundle dir — the same resolution
// dist-server/ gets in production — while cwd/HOME stay in the
// isolated tmp dir. Cleanup unlinks the symlink before rm.
await fs.symlink(
  path.join(REPO_ROOT, 'node_modules'),
  path.join(tmpDir, 'node_modules'),
  'junction',
);
const bundlePath = path.join(tmpDir, 'worker.js');
const appBundlePath = path.join(tmpDir, 'worker-app.js');
const esbuildBin = path.join(REPO_ROOT, 'node_modules', '.bin', 'esbuild');

await check('esbuild bundles supervisor + app clean, sizes under ceilings', async () => {
  assert.ok(fsSync.existsSync(esbuildBin), `esbuild not found at ${esbuildBin} — run npm install first`);
  for (const [entry, outfile] of [
    ['server/workerMain.ts', bundlePath],
    ['server/workerAppMain.ts', appBundlePath],
  ] as const) {
    await execFileAsync(esbuildBin, [
      entry,
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--packages=external',
      `--outfile=${outfile}`,
    ], { cwd: REPO_ROOT });
  }
  const supStat = await fs.stat(bundlePath);
  const appStat = await fs.stat(appBundlePath);
  console.log(`  supervisor bundle: ${String(supStat.size)} bytes, app bundle: ${String(appStat.size)} bytes`);
  assert.ok(supStat.size < 50_000,
    `supervisor bundle re-fattened: ${String(supStat.size)} bytes (must stay bare builtins-only)`);
  assert.ok(appStat.size > 50_000, `app bundle suspiciously small: ${String(appStat.size)}`);
  assert.ok(appStat.size < 1_500_000, `app bundle re-fattened: ${String(appStat.size)} bytes (ceiling 1.5 MB)`);
});

await check('bundle externals: supervisor bare; app allowlist only, denylist absent', async () => {
  const supervisor = await fs.readFile(bundlePath, 'utf-8');
  const supSpecifiers = [...supervisor.matchAll(/(?:from\s*|import\s*\(\s*|import\s+)["']([^"']+)["']/g)]
    .map((m) => m[1])
    .filter((spec) => !spec.startsWith('node:'));
  assert.deepStrictEqual(supSpecifiers, [],
    `supervisor must import node builtins only, got: ${supSpecifiers.join(', ')}`);
  const bundle = await fs.readFile(appBundlePath, 'utf-8');
  const specifiers = new Set<string>();
  for (const match of bundle.matchAll(/(?:from\s*|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
    specifiers.add(match[1]);
  }
  const bare = [...specifiers].filter((s) => !s.startsWith('.') && !s.startsWith('/') && !s.startsWith('node:'));
  const builtins = new Set([
    'assert', 'buffer', 'child_process', 'crypto', 'events', 'fs', 'fs/promises',
    'http', 'https', 'net', 'os', 'path', 'stream', 'timers', 'tls', 'url', 'util', 'v8', 'zlib',
  ]);
  const externals = bare.filter((s) => !builtins.has(s));
  console.log(`  externals: ${externals.sort().join(', ')}`);
  const allowedPrefixes = [
    'express',
    '@modelcontextprotocol/sdk/',
    'firebase-admin',
    'octokit',
  ];
  for (const ext of externals) {
    assert.ok(
      allowedPrefixes.some((p) => ext === p || ext.startsWith(p)),
      `unexpected external in slim worker bundle: ${ext}`,
    );
  }
  for (const denied of ['vite', 'ts-morph', '@google/genai', 'ws', 'dotenv', 'adm-zip', 'react', 'react-dom']) {
    assert.ok(
      !externals.some((e) => e === denied || e.startsWith(`${denied}/`)),
      `denylisted external crept into slim worker bundle: ${denied}`,
    );
  }
  assert.ok(!/import\(['"`]\.\.?\/[^'"`]*\.ts['"`]\)/.test(bundle),
    'bundle still has a runtime import of a local .ts file');
});

// --- Boot --------------------------------------------------------------

function freePort(): number {
  return 18_000 + Math.floor(Math.random() * 20_000);
}

interface Booted {
  child: ChildProcess;
  base: string;
  output: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function bootWorker(env: Record<string, string>): Booted {
  const port = freePort();
  const child = spawn(process.execPath, [bundlePath], {
    cwd: tmpDir,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: tmpDir,
      TMPDIR: tmpDir,
      NODE_ENV: 'production',
      PORT: String(port),
      WORKER_SHARED_SECRET: SECRET,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
  child.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  return { child, base: `http://127.0.0.1:${String(port)}`, output: () => out, exited };
}

async function waitForHealth(booted: Booted, timeoutMs = 90_000): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${booted.base}/internal/health`);
      if (res.ok) return res;
      lastError = new Error(`health HTTP ${String(res.status)}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`worker health never answered: ${String(lastError)}\noutput:\n${booted.output()}`);
}

function childPidsOf(parentPid: number): number[] {
  if (process.platform !== 'linux') return [];
  const pids: number[] = [];
  for (const entry of fsSync.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const status = fsSync.readFileSync(`/proc/${entry}/status`, 'utf8');
      const ppid = /^PPid:\s*(\d+)$/m.exec(status);
      if (ppid && Number(ppid[1]) === parentPid) pids.push(Number(entry));
    } catch { /* process vanished */ }
  }
  return pids;
}

function rssMiB(pid: number): number | null {
  try {
    const status = fsSync.readFileSync(`/proc/${String(pid)}/status`, 'utf8');
    const match = /^VmRSS:\s*(\d+)\s*kB$/m.exec(status);
    return match ? Number(match[1]) / 1024 : null;
  } catch {
    return null;
  }
}

const booted = bootWorker({});
try {
  await check('boot: health role=worker, / 404, verify 401 w/o secret, close wired 200, executors=wired log', async () => {
    const health = await waitForHealth(booted);
    const body = await health.json() as Record<string, unknown>;
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.role, 'worker');

    const root = await fetch(`${booted.base}/`);
    assert.strictEqual(root.status, 404);
    await root.body?.cancel().catch(() => undefined);

    const noSecret = await fetch(`${booted.base}/internal/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'tsc', files: [] }),
    });
    assert.strictEqual(noSecret.status, 401);
    await noSecret.body?.cancel().catch(() => undefined);

    const close = await fetch(`${booted.base}/internal/mcp/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-worker-secret': SECRET },
      body: JSON.stringify({ pairingId: 'pair1', serverId: 'github' }),
    });
    assert.strictEqual(close.status, 200, 'close route must be wired, not 501');
    await close.body?.cancel().catch(() => undefined);

    assert.ok(booted.output().includes('executors=wired'),
      `boot log must carry executors=wired, got:\n${booted.output()}`);
  });

  await check('bootstrap scrub: worker child /proc environ has no secret; RSS tripwire', () => {
    if (process.platform !== 'linux' || !booted.child.pid) {
      console.log('  (skipped: not linux)');
      return;
    }
    const kids = childPidsOf(booted.child.pid);
    assert.strictEqual(kids.length, 1,
      `expected exactly one bootstrapped worker child, got ${String(kids.length)}`);
    const childEnviron = fsSync.readFileSync(`/proc/${String(kids[0])}/environ`, 'utf8');
    assert.ok(!childEnviron.includes(SECRET),
      'shared secret must not appear in the worker child /proc environ');
    assert.ok(!childEnviron.includes('WORKER_SHARED_SECRET'),
      'WORKER_SHARED_SECRET must be removed from the worker child env');
    const parentRss = rssMiB(booted.child.pid);
    const childRss = rssMiB(kids[0]);
    console.log(`  RSS supervisor=${parentRss?.toFixed(1) ?? '?'} MiB worker=${childRss?.toFixed(1) ?? '?'} MiB`);
    if (childRss !== null) {
      assert.ok(childRss < 190, `slim worker RSS ${childRss.toFixed(1)} MiB over 190 MiB tripwire`);
    }
  });

  await check('SIGTERM to supervisor exits 0 (forwarded, graceful)', async () => {
    booted.child.kill('SIGTERM');
    const { code } = await Promise.race([
      booted.exited,
      new Promise<never>((_resolve, reject) => setTimeout(
        () => reject(new Error(`worker did not exit on SIGTERM\n${booted.output()}`)), 20_000,
      )),
    ]);
    assert.strictEqual(code, 0);
  });
} finally {
  booted.child.kill('SIGKILL');
}

await check('SERVICE_ROLE=api refuses to boot the slim entry (non-zero exit)', async () => {
  const bad = bootWorker({ SERVICE_ROLE: 'api' });
  try {
    const { code } = await Promise.race([
      bad.exited,
      new Promise<never>((_resolve, reject) => setTimeout(
        () => reject(new Error(`api-role worker entry kept running\n${bad.output()}`)), 20_000,
      )),
    ]);
    assert.notStrictEqual(code, 0);
    assert.ok(!bad.output().includes('executors=wired'), 'must never listen in api role');
  } finally {
    bad.child.kill('SIGKILL');
  }
});

// Unlink the node_modules symlink first so the recursive rm can
// never be mistaken for deleting through it into the repo tree.
await fs.unlink(path.join(tmpDir, 'node_modules')).catch(() => undefined);
await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);

if (failures.length > 0) {
  console.error(`\nFAIL ${String(failures.length)}/${String(passed + failures.length)} checks:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`\nPASS all ${String(passed)} checks (test-ram-slim-worker)`);
