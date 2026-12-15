// RAM S04 — global 1-heavy-child semaphore + child env caps +
// process-group kill for verify/install subprocesses (R04 wins 2/4/5/8).
//
// Pins:
//   A. withHeavyChildSlot: concurrency is exactly 1, FIFO order, and a
//      queue-wait timeout rejects HEAVY_CHILD_BUSY (timedOut marker set)
//      without wedging the slot for the next waiter.
//   B. Env caps: tscChildEnv carries GOMEMLIMIT=128MiB;
//      projectScriptChildEnv replaces the server's
//      --max-old-space-size with 192 (other flags preserved) + CI/
//      NO_COLOR; installChildEnv is scrubbed (PATH/HOME/npm_config_*
//      pass, secret-shaped vars do not).
//   C. Integration through runProjectScript with stub children: two
//      concurrent builds never overlap, the build child sees the 192
//      cap and no secret env, and a busy slot degrades to the honest
//      exitCode -1 "cannot run" shape.
//   D. runTscNoEmit and ensureDepsInstalled take the same slot (busy
//      slot => HEAVY_CHILD_BUSY / honest install refusal, no spawn).
//   E. Timeout kills the whole process GROUP: a grandchild spawned by
//      the build script does not survive to write its marker.
//   F. Source pins: every npm-install exec site carries an env (no
//      full process.env inheritance left), tsc sites use tscChildEnv.
//
// Negative control: on the pre-S04 base the exports do not exist and
// concurrent builds overlap / inherit the 256 cap + secrets.
//
// Run: TMPDIR=$HOME/tmp-ram-s04 npx tsx server/agent/__tests__/test-ram-verify-semaphore.ts
import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
// Planted parent env the children must / must not see.
process.env.NODE_OPTIONS = '--max-old-space-size=256 --max-semi-space-size=8';
process.env.RAM_S04_SECRET_TOKEN = 'must-never-reach-child';
process.env.npm_config_registry = 'https://registry.example.invalid/';

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wba-ram-verify-semaphore-'));
await fsp.mkdir(path.join(tmp, 'projects'), { recursive: true });
process.chdir(tmp);

const {
  withHeavyChildSlot,
  execHeavyChild,
  scrubbedChildEnv,
  isHeavyChildBusyError,
  tscChildEnv,
  projectScriptChildEnv,
  installChildEnv,
  runProjectScript,
  runTscNoEmit,
  ensureDepsInstalled,
  HEAVY_CHILD_QUEUE_TIMEOUT_MS,
  TSC_GOMEMLIMIT,
} = await import('../geminiService.ts');

// P19-H2: exact secret names that leaked through the old blocklist.
// Planted after import; env builders read process.env at call time.
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '{"type":"service_account","private_key":"planted"}';
process.env.RENDER_DEPLOY_HOOK_URL = 'https://api.render.com/deploy/planted-hook';
process.env.DATABASE_URL = 'postgres://user:planted@host/db';
process.env.AGENT_FIRESTORE_UID = 'planted-uid';
process.env.SOME_CLIENT_ID = 'planted-client-id';
process.env.PORT = '3000';
process.env.VITE_PUBLIC_THING = 'public-by-design';
// AUDIT3 M5: secret-shaped sub-names under allowlisted prefixes, plus
// the proxy/Termux vars that must pass for installs to work at all.
process.env.VITE_API_KEY = 'prefix-secret-vite';
process.env.PUBLIC_SECRET = 'prefix-secret-public';
process.env.PNPM_TOKEN = 'prefix-secret-pnpm';
process.env.NEXT_PUBLIC_TOKEN = 'prefix-secret-next';
process.env.TERMUX_API_KEY = 'prefix-secret-termux';
process.env.HTTPS_PROXY = 'http://proxy.example.invalid:8080';
process.env.no_proxy = 'localhost,127.0.0.1';
process.env.PREFIX = '/data/data/com.termux/files/usr';
process.env.LD_LIBRARY_PATH = '/data/data/com.termux/files/usr/lib';
process.env.TERMUX_VERSION = '0.118.0';

const failures: string[] = [];
let total = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    console.log(`  FAIL: ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
// Hold the slot until released — a fixed-ms holder can expire during a
// slow preamble under load and flake the busy-path checks.
function holdSlot(): { release: () => void; done: Promise<void> } {
  let release: () => void = () => {};
  const done = withHeavyChildSlot('holder', () => new Promise<void>((r) => { release = r; }));
  return { release: () => release(), done };
}

async function makeProject(
  sessionId: string,
  pkg: Record<string, unknown>,
  files: Record<string, string> = {},
): Promise<string> {
  const dir = path.join(tmp, 'projects', sessionId);
  await fsp.mkdir(path.join(dir, 'node_modules'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf-8');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content, 'utf-8');
  }
  return dir;
}

// ---------------------------------------------------------------- A. slot
console.log('A — heavy-child slot (concurrency=1, FIFO, queue timeout):');
await check('queue timeout default is 240s (behind one 180s build + 30s tsc)', () => {
  assert.equal(HEAVY_CHILD_QUEUE_TIMEOUT_MS, 240_000);
});
await check('stub children: max concurrency 1 and FIFO completion order', async () => {
  let active = 0;
  let maxActive = 0;
  const order: string[] = [];
  const stub = (name: string, ms: number) => async (): Promise<string> => {
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(ms);
    active--;
    order.push(name);
    return name;
  };
  const results = await Promise.all([
    withHeavyChildSlot('stub-a', stub('a', 250)),
    withHeavyChildSlot('stub-b', stub('b', 50)),
    withHeavyChildSlot('stub-c', stub('c', 50)),
    withHeavyChildSlot('stub-d', stub('d', 50)),
  ]);
  assert.deepEqual(results, ['a', 'b', 'c', 'd']);
  assert.deepEqual(order, ['a', 'b', 'c', 'd'], `FIFO order broken: ${order.join(',')}`);
  assert.equal(maxActive, 1, `heavy children overlapped: maxActive=${String(maxActive)}`);
});
await check('queue-wait timeout rejects HEAVY_CHILD_BUSY and the slot still frees', async () => {
  const holder = holdSlot();
  await sleep(30); // holder owns the slot
  let busyErr: unknown = null;
  try {
    await withHeavyChildSlot('waiter', () => sleep(1), { queueTimeoutMs: 60 });
  } catch (e) {
    busyErr = e;
  }
  assert.ok(isHeavyChildBusyError(busyErr), `expected HEAVY_CHILD_BUSY, got ${String(busyErr)}`);
  assert.equal((busyErr as { timedOut?: unknown }).timedOut, true, 'busy error must carry the timedOut marker (never cached as a verdict)');
  holder.release();
  await holder.done;
  // The timed-out waiter must not wedge or steal the slot.
  const after = await withHeavyChildSlot('after', async () => 'ran');
  assert.equal(after, 'ran');
});
await check('a throwing holder releases the slot to the FIFO head', async () => {
  const order: string[] = [];
  const failing = withHeavyChildSlot('failing', async () => {
    await sleep(50);
    order.push('failing');
    throw new Error('stub failure');
  }).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
  const next = withHeavyChildSlot('next', async () => {
    order.push('next');
    return 'next-ran';
  });
  assert.equal(await failing, 'stub failure');
  assert.equal(await next, 'next-ran');
  assert.deepEqual(order, ['failing', 'next']);
});

// ---------------------------------------------------------------- B. env
console.log('B — child env caps:');
await check('tscChildEnv: GOMEMLIMIT=128MiB, secret scrubbed, PATH kept', () => {
  assert.equal(TSC_GOMEMLIMIT, '128MiB');
  const env = tscChildEnv();
  assert.equal(env.GOMEMLIMIT, '128MiB');
  assert.equal(env.RAM_S04_SECRET_TOKEN, undefined, 'secret-shaped var leaked into tsc env');
  assert.ok(env.PATH, 'PATH must pass through');
});
await check('projectScriptChildEnv: 256 replaced by 192, other flags + CI/NO_COLOR kept', () => {
  const env = projectScriptChildEnv();
  assert.ok(env.NODE_OPTIONS?.includes('--max-old-space-size=192'), `cap missing: ${String(env.NODE_OPTIONS)}`);
  assert.ok(!env.NODE_OPTIONS?.includes('--max-old-space-size=256'), `server cap leaked: ${String(env.NODE_OPTIONS)}`);
  assert.ok(env.NODE_OPTIONS?.includes('--max-semi-space-size=8'), `other flags dropped: ${String(env.NODE_OPTIONS)}`);
  assert.equal(env.CI, 'true');
  assert.equal(env.NO_COLOR, '1');
  assert.equal(env.RAM_S04_SECRET_TOKEN, undefined);
});
await check('projectScriptChildEnv: space-separated --max-old-space-size 256 also replaced', () => {
  const saved = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = '--max-semi-space-size 8 --max-old-space-size 256';
  try {
    const env = projectScriptChildEnv();
    assert.ok(env.NODE_OPTIONS?.includes('--max-old-space-size=192'), String(env.NODE_OPTIONS));
    assert.ok(!/(^|\s)256(\s|$)/.test(env.NODE_OPTIONS ?? ''), `bare 256 left behind: ${String(env.NODE_OPTIONS)}`);
    assert.ok(env.NODE_OPTIONS?.includes('--max-semi-space-size 8'), `semi-space value eaten: ${String(env.NODE_OPTIONS)}`);
  } finally {
    process.env.NODE_OPTIONS = saved;
  }
});
await check('installChildEnv: PATH/HOME/npm_config pass, secrets scrubbed, no heap cap forced', () => {
  const env = installChildEnv();
  assert.ok(env.PATH, 'PATH must pass (npm needs it)');
  assert.equal(env.HOME, process.env.HOME, 'HOME must pass (~/.npmrc still applies)');
  assert.equal(env.npm_config_registry, 'https://registry.example.invalid/', 'non-secret npm config must pass');
  assert.equal(env.RAM_S04_SECRET_TOKEN, undefined, 'secret-shaped var leaked into install env');
});
await check('P19-H2 allowlist: FIREBASE_SERVICE_ACCOUNT_JSON / RENDER_DEPLOY_HOOK_URL / DATABASE_URL never reach any child env', () => {
  const leaked = ['FIREBASE_SERVICE_ACCOUNT_JSON', 'RENDER_DEPLOY_HOOK_URL', 'DATABASE_URL', 'AGENT_FIRESTORE_UID', 'SOME_CLIENT_ID'];
  for (const [name, env] of [['scrubbed', scrubbedChildEnv()], ['tsc', tscChildEnv()], ['script', projectScriptChildEnv()], ['install', installChildEnv()]] as const) {
    for (const key of leaked) {
      assert.equal(env[key], undefined, `${key} leaked into ${name} child env`);
    }
    assert.ok(!JSON.stringify(env).includes('planted'), `planted secret value present in ${name} child env`);
  }
  // Allowlist positives: dev-server + public client env still pass.
  const env = projectScriptChildEnv();
  assert.equal(env.PORT, '3000', 'PORT must pass for dev servers');
  assert.equal(env.VITE_PUBLIC_THING, 'public-by-design', 'VITE_* is public-by-design and must pass for builds');
});
await check('M5: secret-shaped prefix sub-names refused; proxy + Termux vars pass', () => {
  const refused = ['VITE_API_KEY', 'PUBLIC_SECRET', 'PNPM_TOKEN', 'NEXT_PUBLIC_TOKEN', 'TERMUX_API_KEY'];
  for (const [name, env] of [['scrubbed', scrubbedChildEnv()], ['tsc', tscChildEnv()], ['script', projectScriptChildEnv()], ['install', installChildEnv()]] as const) {
    for (const key of refused) {
      assert.equal(env[key], undefined, `${key} leaked into ${name} child env via its prefix`);
    }
    assert.ok(!JSON.stringify(env).includes('prefix-secret'), `prefix secret value present in ${name} child env`);
    assert.equal(env.HTTPS_PROXY, 'http://proxy.example.invalid:8080', `HTTPS_PROXY must pass (${name})`);
    assert.equal(env.no_proxy, 'localhost,127.0.0.1', `no_proxy must pass (${name})`);
    assert.equal(env.PREFIX, '/data/data/com.termux/files/usr', `Termux PREFIX must pass (${name})`);
    assert.equal(env.LD_LIBRARY_PATH, '/data/data/com.termux/files/usr/lib', `Termux LD_LIBRARY_PATH must pass (${name})`);
    assert.equal(env.TERMUX_VERSION, '0.118.0', `TERMUX_* must pass (${name})`);
  }
});

// ------------------------------------------------- C. runProjectScript
console.log('C — runProjectScript integration (stub children):');
const overlapLog = path.join(tmp, 'overlap.log');
const overlapScript = (name: string): string => `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(overlapLog)}, 'START ${name} ' + Date.now() + '\\n');
await new Promise((r) => setTimeout(r, 450));
fs.appendFileSync(${JSON.stringify(overlapLog)}, 'END ${name} ' + Date.now() + '\\n');
console.log('built ${name}');
`;
await check('two concurrent builds never overlap (one heavy child globally)', async () => {
  await makeProject('ram_build_a', { scripts: { build: 'node ./build.mjs' } }, { 'build.mjs': overlapScript('a') });
  await makeProject('ram_build_b', { scripts: { build: 'node ./build.mjs' } }, { 'build.mjs': overlapScript('b') });
  const [ra, rb] = await Promise.all([
    runProjectScript('build', { sessionId: 'ram_build_a' }),
    runProjectScript('build', { sessionId: 'ram_build_b' }),
  ]);
  assert.ok(!('error' in ra) && ra.success, JSON.stringify(ra));
  assert.ok(!('error' in rb) && rb.success, JSON.stringify(rb));
  const lines = (await fsp.readFile(overlapLog, 'utf-8')).trim().split('\n')
    .map((l) => { const [kind, name, at] = l.split(' '); return { kind, name, at: Number(at) }; });
  assert.equal(lines.length, 4, `expected START/END x2, got ${JSON.stringify(lines)}`);
  const intervals = ['a', 'b'].map((name) => ({
    start: lines.find((l) => l.kind === 'START' && l.name === name)?.at ?? 0,
    end: lines.find((l) => l.kind === 'END' && l.name === name)?.at ?? 0,
  }));
  const [first, second] = intervals.sort((x, y) => x.start - y.start);
  assert.ok(second.start >= first.end,
    `build children overlapped: ${JSON.stringify(intervals)}`);
});
await check('build child sees NODE_OPTIONS 192 cap and no secret env', async () => {
  await makeProject('ram_env', { scripts: { build: 'node ./env.mjs' } }, {
    'env.mjs': `console.log('NODE_OPTIONS=' + String(process.env.NODE_OPTIONS));\nconsole.log('SECRET=' + String(process.env.RAM_S04_SECRET_TOKEN));\nconsole.log('FIREBASE=' + String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON));\nconsole.log('HOOK=' + String(process.env.RENDER_DEPLOY_HOOK_URL));\nconsole.log('CI=' + String(process.env.CI));\n`,
  });
  const r = await runProjectScript('build', { sessionId: 'ram_env' });
  assert.ok(!('error' in r) && r.success, JSON.stringify(r));
  if (!('error' in r)) {
    assert.ok(r.output.includes('--max-old-space-size=192'), `child cap missing: ${r.output}`);
    assert.ok(!r.output.includes('--max-old-space-size=256'), `server cap leaked to child: ${r.output}`);
    assert.ok(r.output.includes('SECRET=undefined'), `secret leaked to child: ${r.output}`);
    assert.ok(!r.output.includes('must-never-reach-child'), 'secret value in child output');
    assert.ok(r.output.includes('FIREBASE=undefined'), `service-account JSON leaked to build child: ${r.output}`);
    assert.ok(r.output.includes('HOOK=undefined'), `deploy hook leaked to build child: ${r.output}`);
    assert.ok(!r.output.includes('planted'), 'planted secret value in build child output');
    assert.ok(r.output.includes('CI=true'), `CI missing: ${r.output}`);
  }
});
await check('busy slot degrades runProjectScript to honest exitCode -1 (never started)', async () => {
  await makeProject('ram_busy', { scripts: { build: 'node ./build.mjs' } }, { 'build.mjs': `console.log('should not run');\n` });
  const holder = holdSlot();
  await sleep(30);
  const r = await runProjectScript('build', { sessionId: 'ram_busy' }, { queueTimeoutMs: 60 });
  holder.release();
  await holder.done;
  assert.ok(!('error' in r), JSON.stringify(r));
  if (!('error' in r)) {
    assert.equal(r.success, false, JSON.stringify(r));
    assert.equal(r.exitCode, -1, `busy must be exitCode -1, got ${JSON.stringify(r)}`);
    assert.ok(r.message.includes('Cannot run build'), r.message);
    assert.ok(!r.output.includes('should not run'), 'script ran despite busy slot');
  }
});

// ------------------------------------------- D. tsc + ensureDepsInstalled
console.log('D — runTscNoEmit / ensureDepsInstalled take the same slot:');
await check('runTscNoEmit queues behind the slot (busy => HEAVY_CHILD_BUSY, no spawn)', async () => {
  const dir = await makeProject('ram_tsc', { name: 'ram-tsc' }, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { noEmit: true, strict: true }, include: ['src'] }),
    'src/index.ts': 'export const x: number = 1;\n',
  });
  const holder = holdSlot();
  await sleep(30);
  let busyErr: unknown = null;
  try {
    await runTscNoEmit(dir, [path.join(dir, 'src', 'index.ts')], { queueTimeoutMs: 60 });
  } catch (e) {
    busyErr = e;
  }
  holder.release();
  await holder.done;
  assert.ok(isHeavyChildBusyError(busyErr), `expected HEAVY_CHILD_BUSY, got ${String(busyErr)}`);
  // And uncontended, the real tsc child still runs clean. One retry:
  // under suite load the native tsc spawn can exceed its own 30 s
  // timeout, which is an environment flake, not a semaphore defect.
  let ok: { stdout: string } | null = null;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2 && !ok; attempt++) {
    try {
      ok = await runTscNoEmit(dir, [path.join(dir, 'src', 'index.ts')]);
    } catch (e) {
      lastErr = e;
      if (!(e instanceof Error && 'timedOut' in e && e.timedOut === true)) break;
    }
  }
  assert.ok(ok, `uncontended tsc must pass, got ${String(lastErr)} stdout=${String((lastErr as { stdout?: unknown })?.stdout ?? '')}`);
  assert.equal(typeof ok.stdout, 'string');
});
await check('ensureDepsInstalled queues behind the slot (busy => honest refusal)', async () => {
  const dir = path.join(tmp, 'projects', 'ram_install');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'package.json'),
    JSON.stringify({ name: 'ram-install', dependencies: { 'left-pad': '1.3.0' } }), 'utf-8');
  const holder = holdSlot();
  await sleep(30);
  const r = await ensureDepsInstalled(dir, 'ram_install', { queueTimeoutMs: 60 });
  holder.release();
  await holder.done;
  assert.equal(r.success, false, JSON.stringify(r));
  assert.ok(r.message.includes('Cannot install'), r.message);
  assert.ok(!fs.existsSync(path.join(dir, 'node_modules')), 'npm spawned despite busy slot');
});

// ------------------------------------------------- E. process-group kill
console.log('E — timeout kills the whole process group:');
await check('grandchild of a timed-out build does not survive', async () => {
  const marker = path.join(tmp, 'grandchild-survived.txt');
  const grandchild = `
import fs from 'node:fs';
setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'survived'); }, 1500);
setTimeout(() => {}, 10000);
`;
  const build = `
import { spawn } from 'node:child_process';
spawn(process.execPath, ['./grandchild.mjs'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 10000));
`;
  await makeProject('ram_groupkill', { scripts: { build: 'node ./build.mjs' } }, {
    'build.mjs': build,
    'grandchild.mjs': grandchild,
  });
  const r = await runProjectScript('build', { sessionId: 'ram_groupkill' }, { timeoutMs: 400 });
  assert.ok(!('error' in r), JSON.stringify(r));
  if (!('error' in r)) {
    assert.equal(r.success, false, JSON.stringify(r));
    assert.ok(r.message.includes('timed out'), `must name the timeout: ${r.message}`);
  }
  // Grandchild would write at ~1.5s if it had been orphaned.
  await sleep(2000);
  assert.ok(!fs.existsSync(marker), 'grandchild survived the timeout kill (orphaned tree)');
});

// ------------------------------------------------- F. source pins
console.log('F — source pins (no full-env install spawn left):');
await check('every npm install exec site goes through the heavy-child slot; tsc sites use tscChildEnv', async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const src = await fsp.readFile(path.join(repoRoot, 'server', 'agent', 'geminiService.ts'), 'utf-8');
  // P19-H1: pin the SLOT, not just env presence — install tools
  // (install_applet_package/dependencies) included.
  const slottedNpm = src.split("execHeavyChild('npm'").length - 1;
  assert.ok(slottedNpm >= 5, `expected >=5 slotted npm sites (ensure x2 + install tools x3), found ${String(slottedNpm)}`);
  assert.ok(!src.includes("execFilePromise('npm'"), 'an npm spawn bypasses the heavy-child slot');
  const npmLines = src.split('\n').filter((l) => /execHeavyChild\('npm'/.test(l));
  for (const line of npmLines) {
    assert.ok(line.includes('env:'), `npm spawn without env (full process.env leak): ${line.trim()}`);
  }
  // Baseline/debug/lazy tsc: slotted pinned repo tsc + baseline label,
  // no npx tsc left (audit pass3: npx in a session project executes a
  // planted project-local bin).
  assert.ok((src.split('execHeavyChild(pinnedRepoTscBin()').length - 1) >= 2, 'debug/lazy tsc must go through the slot with the pinned bin');
  assert.ok(!src.includes("execHeavyChild('npx'"), 'an npx tsc site resolves project-local bins');
  assert.ok(src.includes("label: 'baseline tsc --noEmit'"), 'reviewer baseline tsc must go through the slot');
  assert.ok(!src.includes("execPromise('npx tsc"), 'a shell npx tsc bypasses slot + env scrub');
  const tscEnvSites = src.split('env: tscChildEnv()').length - 1;
  assert.equal(tscEnvSites, 6, `expected 6 tsc env sites (runTscNoEmit x3 + baseline/debug/lazy), found ${String(tscEnvSites)}`);
  assert.ok(src.includes('timeout: 30000'), 'tsc 30s timeout literal must stay (test-bg-compile-fix pin)');
  assert.ok(src.includes('detached: process.platform'), 'heavy child must spawn detached (own process group)');
  assert.ok(src.includes('process.kill(-child.pid'), 'timeout must kill the process group');
});

// ------------------------------------------------- G. slot cannot wedge
console.log('G — setsid grandchild holding stdout cannot wedge the slot (P19-H3):');
await check('leader exits, setsid grandchild holds pipe: settles via exit+drain, slot frees', async () => {
  // Direct heavy child (no npm parent) so the timing measures the
  // drain settle, not npm startup under load.
  const dir = await makeProject('ram_setsid_exit', { name: 'ram-setsid' }, {
    'leader.mjs': `
import { spawn } from 'node:child_process';
const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { detached: true, stdio: 'inherit' });
gc.unref();
console.log('leader done');
`,
  });
  const started = Date.now();
  const r = await execHeavyChild(process.execPath, ['./leader.mjs'], {
    cwd: dir, timeout: 20000, env: scrubbedChildEnv(), label: 'setsid-exit stub',
  });
  const elapsed = Date.now() - started;
  assert.ok(r.stdout.includes('leader done'), r.stdout);
  assert.ok(elapsed < 6000, `settled only after grandchild exit (${String(elapsed)}ms) — slot would wedge`);
  // Slot is free for the next child.
  const after = await withHeavyChildSlot('after-setsid', async () => 'ran');
  assert.equal(after, 'ran');
});
await check('timeout + setsid grandchild holding pipe: force-settles, slot frees', async () => {
  const build = `
import { spawn } from 'node:child_process';
const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { detached: true, stdio: 'inherit' });
gc.unref();
await new Promise((r) => setTimeout(r, 10000));
`;
  await makeProject('ram_setsid_timeout', { scripts: { build: 'node ./build.mjs' } }, { 'build.mjs': build });
  const started = Date.now();
  const r = await runProjectScript('build', { sessionId: 'ram_setsid_timeout' }, { timeoutMs: 400 });
  const elapsed = Date.now() - started;
  assert.ok(!('error' in r), JSON.stringify(r));
  if (!('error' in r)) {
    assert.equal(r.success, false, JSON.stringify(r));
    assert.ok(r.message.includes('timed out'), r.message);
  }
  assert.ok(elapsed < 7000, `force-settle took ${String(elapsed)}ms — slot wedged by inherited stdout`);
  const after = await withHeavyChildSlot('after-setsid-timeout', async () => 'ran');
  assert.equal(after, 'ran');
});

// ------------------------------------------------- H. maxBuffer boundary
console.log('H — maxBuffer exact-fill boundary (P19-M1):');
await check('output past an exactly-filled buffer rejects ERR_CHILD_PROCESS_STDIO_MAXBUFFER', async () => {
  const dir = await makeProject('ram_maxbuffer', { name: 'ram-maxbuffer' }, {
    'spew.mjs': `process.stdout.write('x'.repeat(1024));\nsetTimeout(() => { process.stdout.write('y'.repeat(100)); }, 50);\nsetTimeout(() => {}, 200);\n`,
  });
  let err: unknown = null;
  try {
    await execHeavyChild(process.execPath, ['./spew.mjs'], {
      cwd: dir, timeout: 10000, env: scrubbedChildEnv(), maxBuffer: 1024, label: 'maxbuffer stub',
    });
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'exact-fill overflow must not report success');
  assert.equal((err as { code?: unknown }).code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', String(err));
  assert.equal((err as { timedOut?: unknown }).timedOut, false, 'maxBuffer kill is not a timeout');
});

if (failures.length) {
  console.error(`\nFAIL (${String(failures.length)}/${String(total)}):\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`\nPASS: ${String(total)} checks`);
