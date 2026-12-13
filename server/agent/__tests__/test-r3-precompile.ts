// Round-3 precompile (2026-12-02): the server runs on plain Node, not tsx.
//
//   P1  no variable-specifier dynamic import of a local module survives
//       in server/agent/* — esbuild leaves such an import as a runtime
//       import, and plain node cannot resolve './durableMemory.ts'
//       (no .js counterpart on disk), silently degrading cloud/durable
//       memory to local-only. The two former sites (handoff.ts,
//       persona.ts) must now be literal imports of './durableMemory.ts'.
//   P2  the esbuild server-bundle step exists (package.json build:server,
//       wired into `npm run build`) and render.yaml starts plain node
//       (startCommand `node dist-server/server.js`); dist-server/ is
//       gitignored build output.
//   P3  the bundle built by esbuild contains the durableMemory code and
//       no runtime import of a local .ts specifier.
//   P4  the bundled server boots under plain `node` in a temp cwd:
//       /api/health 200, /api/skills 200, /api/memory/status 200 with
//       mode 'local' — the bundled durableMemory module executing under
//       plain node, not a failed import falling back to local-only.
//
// Run: npx tsx server/agent/__tests__/test-r3-precompile.ts
// Exit 0 on pass, non-zero on failure.
//
// Every check is a NEGATIVE CONTROL: each assertion FAILS on the pre-fix
// behaviour (variable-specifier imports, tsx start command, missing
// bundle step) and passes only with the fix.

import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const TOKEN = 'r3-precompile-test-server-token-0123456789abcdef';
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

// R2-P3-S29-L2: OS-assigned free port, never a random 18000-18999
// pick that can collide with a stale/other test server.
const PORT = await pickFreePort();

process.env.SERVER_AUTH_TOKEN = TOKEN;
process.env.GEMINI_API_KEY = '';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const AGENT_DIR = path.join(REPO_ROOT, 'server', 'agent');
const BUNDLE = path.join(REPO_ROOT, 'dist-server', 'server.js');
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r3-precompile-'));
process.chdir(TMP_DIR);

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  return Promise.resolve()
    .then(fn)
    .catch((err: unknown) => {
      failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    });
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// P1 — no variable-specifier dynamic import of a local module in server/agent/*
// ---------------------------------------------------------------------------
const agentFiles = (await fs.readdir(AGENT_DIR))
  .filter((f) => f.endsWith('.ts'))
  .map((f) => path.join(AGENT_DIR, f));

// A dynamic import arg is a literal only when it is a quoted string with
// no interpolation: '...' / "..." / `...` without ${. Anything else
// (identifier, concatenation, template with ${) is a variable specifier
// that esbuild cannot bundle.
const LITERAL_ARG = /^'[^']*'$|^"[^"]*"$|^`[^`$]*`$/;

await check('P1 no variable-specifier dynamic import in server/agent/*.ts', async () => {
  const offenders: string[] = [];
  for (const file of agentFiles) {
    const src = await fs.readFile(file, 'utf-8');
    for (const m of src.matchAll(/import\(\s*([^)]*?)\s*\)/g)) {
      const arg = m[1].trim();
      if (!LITERAL_ARG.test(arg)) {
        offenders.push(`${path.basename(file)}: import(${arg})`);
      }
    }
  }
  assert.deepStrictEqual(offenders, [], `variable-specifier dynamic imports survive: ${offenders.join('; ')}`);
});

await check('P1 handoff.ts imports durableMemory with a literal specifier', async () => {
  const src = await fs.readFile(path.join(AGENT_DIR, 'handoff.ts'), 'utf-8');
  assert.ok(src.includes("import('./durableMemory.ts')"), 'handoff.ts has no literal import of ./durableMemory.ts');
  assert.ok(!src.includes('DURABLE_MEMORY_SPEC'), 'handoff.ts still defines the variable specifier');
});

await check('P1 persona.ts imports durableMemory with a literal specifier', async () => {
  const src = await fs.readFile(path.join(AGENT_DIR, 'persona.ts'), 'utf-8');
  assert.ok(src.includes("import('./durableMemory.ts')"), 'persona.ts has no literal import of ./durableMemory.ts');
  assert.ok(!/const specifier: string/.test(src), 'persona.ts still defines the variable specifier');
});

// ---------------------------------------------------------------------------
// P2 — bundle step + plain-Node start command + gitignore
// ---------------------------------------------------------------------------
await check('P2 package.json build runs the esbuild server bundle step', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf-8')) as {
    scripts: Record<string, string | undefined>;
  };
  const buildServer = pkg.scripts['build:server'] ?? '';
  assert.ok(
    buildServer.includes('esbuild server.ts --bundle --platform=node --format=esm --packages=external'),
    `build:server missing or wrong: ${buildServer}`,
  );
  assert.ok(buildServer.includes('--outfile=dist-server/server.js'), 'build:server must emit dist-server/server.js');
  assert.ok((pkg.scripts.build ?? '').includes('build:server'), '`npm run build` must invoke build:server');
  assert.ok((pkg.scripts.start ?? '').includes('node dist-server/server.js'), '`npm start` must run plain node on the bundle');
});

await check('P2 render.yaml starts plain node on the bundle', async () => {
  const yaml = await fs.readFile(path.join(REPO_ROOT, 'render.yaml'), 'utf-8');
  // A15-H2: heap cap rides the startCommand; per-role builds.
  assert.ok(yaml.includes('startCommand: node --max-old-space-size=256 --max-semi-space-size=8 dist-server/server.js'), 'render.yaml api startCommand is not heap-capped plain node on server.js');
  assert.ok(!yaml.includes('startCommand: npx tsx server.ts'), 'render.yaml still starts via tsx');
  assert.ok(yaml.includes('npm ci --include=dev && npm run build:api'), 'api buildCommand must be npm ci + build:api');
  assert.ok(yaml.includes('npm ci --include=dev && npm run build:worker'), 'worker buildCommand must be npm ci + build:worker');
});

await check('P2 dist-server/ is gitignored build output', async () => {
  const ignore = await fs.readFile(path.join(REPO_ROOT, '.gitignore'), 'utf-8');
  assert.ok(ignore.split('\n').some((l) => l.trim() === 'dist-server/'), '.gitignore must list dist-server/');
});

// ---------------------------------------------------------------------------
// P3 — build the bundle, assert durableMemory is inside it, no runtime import
// ---------------------------------------------------------------------------
const esbuildBin = path.join(REPO_ROOT, 'node_modules', '.bin', 'esbuild');
await check('P3 esbuild bundles server.ts clean', async () => {
  if (!(await exists(esbuildBin))) {
    throw new Error(`esbuild not found at ${esbuildBin} — run npm install in the worktree first.`);
  }
  await fs.mkdir(path.join(REPO_ROOT, 'dist-server'), { recursive: true });
  await execFileAsync(esbuildBin, [
    'server.ts',
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--packages=external',
    '--outfile=dist-server/server.js',
  ], { cwd: REPO_ROOT });
  assert.ok(await exists(BUNDLE), 'bundle was not produced');
  const stat = await fs.stat(BUNDLE);
  assert.ok(stat.size > 1_000_000, `bundle suspiciously small: ${String(stat.size)} bytes`);
});

await check('P3 bundle contains durableMemory code, no runtime local .ts import', async () => {
  const bundle = await fs.readFile(BUNDLE, 'utf-8');
  assert.ok(bundle.includes('isCloudEnabled'), 'durableMemory code (isCloudEnabled) missing from bundle');
  assert.ok(!/import\([^)]*durableMemory[^)]*\)/.test(bundle), 'bundle still has a runtime import of durableMemory');
  assert.ok(!/import\(['"`]\.\.?\/[^'"`]*\.ts['"`]\)/.test(bundle), 'bundle still has a runtime import of a local .ts file');
});

// ---------------------------------------------------------------------------
// P4 — boot the bundle under plain node in a temp cwd
// ---------------------------------------------------------------------------
await fs.mkdir(path.join(TMP_DIR, 'dist'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'dist', 'index.html'), '<!doctype html><title>stub</title>\n');

const childEnv: NodeJS.ProcessEnv = {
  ...process.env,
  NODE_ENV: 'production',
  PORT: String(PORT),
  SERVER_AUTH_TOKEN: TOKEN,
  npm_config_fetch_retries: '0',
  npm_config_fetch_retry_mintimeout: '500',
  npm_config_fetch_retry_maxtimeout: '2000',
};
const child: ChildProcess = spawn(process.execPath, [BUNDLE], {
  cwd: TMP_DIR,
  env: childEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let childStderr = '';
child.stderr?.on('data', (d: Buffer) => {
  childStderr += d.toString();
  if (childStderr.length > 20000) childStderr = childStderr.slice(-20000);
});
let childStdout = '';
child.stdout?.on('data', (d: Buffer) => {
  childStdout += d.toString();
  if (childStdout.length > 20000) childStdout = childStdout.slice(-20000);
});

const base = `http://127.0.0.1:${String(PORT)}`;
let childDone = false;
child.on('exit', () => {
  childDone = true;
});

async function waitForHealth(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (childDone) throw new Error(`bundled server exited during boot. stderr tail:\n${childStderr.slice(-3000)}`);
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) {
      throw new Error(`bundled server did not answer /api/health within ${String(timeoutMs)} ms. stderr tail:\n${childStderr.slice(-3000)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

await check('P4 bundled server boots under plain node, /api/health 200', async () => {
  await waitForHealth(30000);
  const r = await fetch(`${base}/api/health`);
  assert.strictEqual(r.status, 200, `health status ${String(r.status)}`);
  const body = (await r.json()) as Record<string, unknown>;
  assert.strictEqual(body.status, 'ok', `health status field is ${String(body.status)}, expected ok (stub dist present)`);
});

await check('P4 /api/skills 200 under plain node', async () => {
  const r = await fetch(`${base}/api/skills`, { headers: { Authorization: `Bearer ${TOKEN}`, 'x-nexus-pairing': 'ffffffffffffffffffffffffffffffff' } });
  assert.strictEqual(r.status, 200, `skills status ${String(r.status)}`);
  const body = (await r.json()) as { skills?: unknown[] };
  assert.ok(Array.isArray(body.skills) && body.skills.length > 0, 'skills list empty');
});

await check('P4 /api/memory/status 200, mode local — bundled durableMemory executes', async () => {
  const r = await fetch(`${base}/api/memory/status`, { headers: { Authorization: `Bearer ${TOKEN}`, 'x-nexus-pairing': 'ffffffffffffffffffffffffffffffff' } });
  assert.strictEqual(r.status, 200, `memory/status status ${String(r.status)}`);
  const body = (await r.json()) as Record<string, unknown>;
  assert.strictEqual(body.mode, 'local', `memory mode is ${String(body.mode)}, expected local with no cloud creds`);
  assert.strictEqual(body.configured, false, 'memory should report configured=false with no cloud creds');
});

await check('P4 boot log has no module-resolution failure', () => {
  const log = childStdout + childStderr;
  assert.ok(!/ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package/.test(log), `boot log shows a resolution failure:\n${log.slice(-2000)}`);
});

child.kill('SIGTERM');
await new Promise<void>((resolve) => {
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    resolve();
  }, 5000);
  child.once('exit', () => {
    clearTimeout(timer);
    resolve();
  });
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`test-r3-precompile: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  console.error(`  (temp cwd left at ${TMP_DIR} for inspection)`);
  process.exit(1);
}
console.log(`test-r3-precompile: all ${String(checks)} checks passed`);
