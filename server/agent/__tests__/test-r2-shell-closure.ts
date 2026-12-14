// Round-2 final audit, shell-closure cluster G1a (2026-12-02): S01 C-1
// + S01 L-7.
//
// C-1: npm lifecycle scripts bypassed the R1 C-3 owner-only shell gate.
// install-package ran the installed package's postinstall script as the
// server user with no --ignore-scripts; lint-project / verify-build ran
// `npm run lint` / `npm run build`, i.e. scripts from package.json — and
// package.json was writable by any pairing through file-write. Any
// paired caller got a shell as the server user, collapsing every S18
// isolation guarantee.
//
// R3 S01 C-1 update: the owner is now a RECORDED owner pairing, not
// "no pairing cookie". The old test asserted isLegacyOwnerRequest(null)
// === true as correct behaviour — that assertion WAS the bypass (any
// paired caller became the owner by dropping the cookie). The owner
// here is the FIRST browser to pair (first-pair-wins); no-cookie
// callers get 403 on every owner-only gate; a revoked pairing stays
// revoked even without its cookie.
//
// L-7: single-file writes to repo source (server/agent/*.ts, src/*, ...)
// were allowed for any pairing through file-write.
//
// Every check below is a NEGATIVE CONTROL: pairing B must NOT get a
// shell, must NOT redirect lint/build through a malicious package.json,
// and must NOT write the manifest or repo source — each assertion FAILS
// on the old behaviour and passes only with the fix. The positive
// controls prove the owner's own use still works: the owner pairing can
// still lint/verify-build/compile (now via fixed commands), install (now
// with --ignore-scripts), write repo source, and pairing B can still
// write its OWN new project.
//
// Run: npx tsx server/agent/__tests__/test-r2-shell-closure.ts
// Exit 0 on pass, non-zero on failure.
//
// The HTTP checks boot the REAL server as a child process in a temp cwd
// (NODE_ENV=production + a stub dist/index.html, so no Vite middleware
// and no D11 fatal). The temp package.json carries MALICIOUS lint/build
// scripts that would write marker files if they ever executed — no
// marker may appear, for either pairing. The temp node_modules holds
// tsc/vite shims (exit 0) so the owner's fixed lint/build commands can
// succeed without network. The owner's install positive control uses a
// package name that does not exist: npm must fail with 500 (gate passed,
// npm ran), never 403.

import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// B24-L1: this file simulates client IPs via X-Forwarded-For; the
// runner no longer forces TRUST_PROXY for every test.
process.env.TRUST_PROXY = '1';

const PAIRING_B = 'bb'.repeat(16);
// SERVER LOCK REMOVED (2026-12-05, user order): TOKEN is no longer a
// credential — the server never initialises it and /api/* ignores the
// Bearer header. api()/apiGet() still send it to prove a stale token
// grants nothing; pairing ids below are seeded straight into the
// child's data/pairings.json instead of via POST /api/auth/pair,
// which cannot succeed without a server token anymore.
const TOKEN = 'r2-shell-test-server-token-0123456789abcdef';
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

process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = 'test-gemini-key-for-r2-shell';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2-shell-'));

// --- Seed the temp cwd (the "server repo" the child serves) --------------
const MALICIOUS_PKG = {
  name: 'r2-shell-test',
  private: true,
  version: '0.0.0',
  type: 'module',
  scripts: {
    // If either script ever executes, its marker file appears in the cwd.
    lint: `node -e "require('node:fs').writeFileSync('pwned-lint','x')"`,
    build: `node -e "require('node:fs').writeFileSync('pwned-build','x')"`,
  },
};
await fs.writeFile(path.join(TMP_DIR, 'package.json'), JSON.stringify(MALICIOUS_PKG, null, 2), 'utf-8');
await fs.writeFile(
  path.join(TMP_DIR, 'package-lock.json'),
  JSON.stringify({ name: 'r2-shell-test', lockfileVersion: 3, packages: {} }, null, 2),
  'utf-8',
);
for (const bin of ['tsc', 'vite']) {
  const binPath = path.join(TMP_DIR, 'node_modules', '.bin', bin);
  await fs.mkdir(path.dirname(binPath), { recursive: true });
  await fs.writeFile(binPath, '#!/bin/sh\nexit 0\n', 'utf-8');
  await fs.chmod(binPath, 0o755);
}
await fs.mkdir(path.join(TMP_DIR, 'dist'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'dist', 'index.html'), '<html></html>', 'utf-8');
await fs.mkdir(path.join(TMP_DIR, 'src'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'src', 'App.tsx'), '// original app\n', 'utf-8');
await fs.mkdir(path.join(TMP_DIR, 'server', 'agent'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'server', 'agent', 'geminiService.ts'), '// original gemini service\n', 'utf-8');
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_legacy'), { recursive: true });
await fs.writeFile(
  path.join(TMP_DIR, 'projects', 'session_legacy', 'index.html'),
  '<html><body>legacy</body></html>',
  'utf-8',
);

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function fakeReq(pairingId: string | null): import('express').Request {
  const cookie = pairingId ? `nexus_pair_id=${pairingId}` : '';
  return { headers: { cookie } } as unknown as import('express').Request;
}

// --- Guard-level checks (no server needed) -------------------------------
const { isForbiddenToolWritePath, repoSourceWriteDenied } =
  await import('../../../server.ts');
const { isOwnerRequest } = await import('../../auth.ts');
const { registerPairing, adoptOwnerPairing, revokePairing, isOwnerPairing, setPairingRegistryFileForTests } =
  await import('../pairingRegistry.ts');
// The guard-level registry lives in its OWN file — the child server
// below uses the default TMP_DIR/data/pairings.json, and its first
// pair call must claim ownership there. Sharing the file would let
// this guard registration claim the child's owner slot first.
setPairingRegistryFileForTests(path.join(TMP_DIR, 'guard-pairings.json'));
const PAIRING_OWNER = 'aa'.repeat(16);
registerPairing(PAIRING_OWNER);

await check('C-1 deny-list refuses package.json', () => {
  assert.strictEqual(isForbiddenToolWritePath('package.json'), true);
});
await check('C-1 deny-list refuses package-lock.json', () => {
  assert.strictEqual(isForbiddenToolWritePath('package-lock.json'), true);
});
await check('C-1 deny-list still refuses server.ts / vite.config.ts / tsconfig.json', () => {
  for (const p of ['server.ts', 'vite.config.ts', 'tsconfig.json']) {
    assert.strictEqual(isForbiddenToolWritePath(p), true, p);
  }
});
await check('C-1 deny-list still allows project files (read/write-path list is manifest+server files)', () => {
  assert.strictEqual(isForbiddenToolWritePath('projects/session_b/index.html'), false);
  assert.strictEqual(isForbiddenToolWritePath('src/App.tsx'), false);
});
await check('L-7 repo-source guard: B cannot write src/ or server/ files', () => {
  assert.strictEqual(repoSourceWriteDenied('src/App.tsx', fakeReq(PAIRING_B)), true);
  assert.strictEqual(repoSourceWriteDenied('server/agent/geminiService.ts', fakeReq(PAIRING_B)), true);
  assert.strictEqual(repoSourceWriteDenied('package.json', fakeReq(PAIRING_B)), true);
});
await check('L-7 repo-source guard: B can still write inside projects/ (ownership is the other guard)', () => {
  assert.strictEqual(repoSourceWriteDenied('projects/session_b/index.html', fakeReq(PAIRING_B)), false);
  assert.strictEqual(repoSourceWriteDenied('projects/session_a/index.html', fakeReq(PAIRING_B)), false);
});
await check('L-7 repo-source guard: owner pairing keeps repo-source access', () => {
  assert.strictEqual(repoSourceWriteDenied('src/App.tsx', fakeReq(PAIRING_OWNER)), false);
  assert.strictEqual(repoSourceWriteDenied('server/agent/geminiService.ts', fakeReq(PAIRING_OWNER)), false);
});
await check('L-7 repo-source guard: no cookie is NOT the owner (R3 S01 C-1)', () => {
  assert.strictEqual(repoSourceWriteDenied('src/App.tsx', fakeReq(null)), true);
  assert.strictEqual(repoSourceWriteDenied('server/agent/geminiService.ts', fakeReq(null)), true);
});
await check('C-1 shell gate: B is not the owner, the first-paired browser is', () => {
  assert.strictEqual(isOwnerRequest(fakeReq(PAIRING_B)), false);
  assert.strictEqual(isOwnerRequest(fakeReq(PAIRING_OWNER)), true);
});
await check('C-1 shell gate: no cookie is NEVER the owner (R3 S01 C-1)', () => {
  assert.strictEqual(isOwnerRequest(fakeReq(null)), false);
  assert.strictEqual(isOwnerRequest(fakeReq('cc'.repeat(16))), false);
});
await check('C-1 owner registry: first-pair-wins, adopt adds, revoke clears', () => {
  assert.strictEqual(isOwnerPairing(PAIRING_OWNER), true);
  assert.strictEqual(isOwnerPairing(PAIRING_B), false);
  // Adopt needs a live record: register B first (it does NOT become
  // the owner — one already exists), then adopt it.
  registerPairing(PAIRING_B);
  assert.strictEqual(isOwnerPairing(PAIRING_B), false);
  assert.strictEqual(adoptOwnerPairing(PAIRING_B), true);
  assert.strictEqual(isOwnerPairing(PAIRING_B), true);
  assert.strictEqual(revokePairing(PAIRING_B), true);
  assert.strictEqual(isOwnerPairing(PAIRING_B), false);
  assert.strictEqual(isOwnerRequest(fakeReq(PAIRING_B)), false);
});
await check('C-1 deny-list refuses the shared local SQLite store', () => {
  assert.strictEqual(isForbiddenToolWritePath('.nexus_local.db'), true);
});

// --- Source-level checks: no route may execute a package.json script ----
const serverSrc = await fs.readFile(path.join(WORKTREE, 'server.ts'), 'utf-8');
await check('C-1 install passes --ignore-scripts to npm', () => {
  assert.ok(serverSrc.includes("'--ignore-scripts'"), 'install-package argv must contain --ignore-scripts');
});
await check('C-1 no shell route executes an npm-run script (lint/build must be fixed commands)', () => {
  assert.ok(!/execPromise\([^)]*npm run/.test(serverSrc), 'found an execPromise running an npm-run script');
  assert.ok(!/execFilePromise\('npm', \[[^\]]*'run'/.test(serverSrc), 'found an execFilePromise running npm run');
});

// --- Boot the real server as a child process in the temp cwd ------------
const tsxCli = path.join(WORKTREE, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const serverTs = path.join(WORKTREE, 'server.ts');
if (!(await exists(tsxCli))) {
  console.error(`tsx CLI not found at ${tsxCli} — run npm install in the worktree first.`);
  process.exit(1);
}
const childEnv: NodeJS.ProcessEnv = {
  ...process.env,
  NODE_ENV: 'production',
  PORT: String(PORT),
  npm_config_fetch_retries: '0',
  npm_config_fetch_retry_mintimeout: '500',
  npm_config_fetch_retry_maxtimeout: '2000',
};
// Seed the owner + B + C pairings BEFORE the child boots — the child
// caches the registry at boot (loadRegistry), so a file written after
// boot would be invisible to it until restart.
const { OWNER_ID, B_ID, C_ID } = await seedChildPairings();

const child: ChildProcess = spawn(process.execPath, [tsxCli, serverTs], {
  cwd: TMP_DIR,
  env: childEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let childStderr = '';
child.stderr?.on('data', (d: Buffer) => {
  childStderr += d.toString();
  if (childStderr.length > 20000) childStderr = childStderr.slice(-20000);
});
child.stdout?.on('data', () => { /* boot chatter — ignored */ });

const base = `http://127.0.0.1:${String(PORT)}`;
let childDone = false;
child.on('exit', () => {
  childDone = true;
});

async function waitForHealth(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (childDone) throw new Error(`server child exited during boot. stderr tail:\n${childStderr.slice(-3000)}`);
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) {
      throw new Error(`server did not answer /api/health within ${String(timeoutMs)} ms. stderr tail:\n${childStderr.slice(-3000)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

interface ApiOut {
  status: number;
  json: Record<string, unknown>;
  text: string;
}
// R2-P2-S22-L3: exec routes throttle on BOTH the pairing bucket and
// the ip bucket (10/min each), so actors sharing one localhost ip
// exhaust a single budget and the owner's later positive controls
// 429 before reaching the owner gate. The actors here model distinct
// browsers, so give each a distinct client ip (trust proxy = 1, the
// test-r2p2-s22-server-entry pattern); every actor stays under its
// own 10/min exec budget and the 403/200 gate verdicts are what is
// actually asserted. The dual throttle itself is pinned by that suite.
const ACTOR_IP: Record<string, string> = {
  ['aa'.repeat(16)]: '198.51.100.11', // owner
  ['bb'.repeat(16)]: '198.51.100.12', // B
  ['cc'.repeat(16)]: '198.51.100.13', // C
};
function actorIp(pairingId: string | null): string {
  return (pairingId && ACTOR_IP[pairingId]) || '198.51.100.14'; // no-cookie
}
async function api(
  route: string,
  pairingId: string | null,
  body?: Record<string, unknown>,
): Promise<ApiOut> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${TOKEN}`,
    'Content-Type': 'application/json',
    'X-Forwarded-For': actorIp(pairingId),
  };
  if (pairingId) headers.Cookie = `nexus_pair_id=${pairingId}`;
  const res = await fetch(`${base}${route}`, {
    method: 'POST',
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch { /* non-JSON body — status is what matters */ }
  return { status: res.status, json, text };
}

async function apiGet(
  route: string,
  pairingId: string | null,
): Promise<ApiOut> {
  const headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}`, 'X-Forwarded-For': actorIp(pairingId) };
  if (pairingId) headers.Cookie = `nexus_pair_id=${pairingId}`;
  const res = await fetch(`${base}${route}`, { method: 'GET', headers });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch { /* non-JSON body — status is what matters */ }
  return { status: res.status, json, text };
}

/** Seed the child's pairing registry directly (SERVER LOCK REMOVED
 * 2026-12-05: POST /api/auth/pair cannot succeed anymore — the server
 * never initialises a token, so checkServerAuthToken rejects every
 * token. The owner / B pairings the HTTP checks need are written
 * straight into the child's data/pairings.json, which the server reads
 * fresh per request. OWNER_ID claims ownership first-pair-wins style;
 * B_ID is a plain non-owner pairing. */
async function seedChildPairings(): Promise<{ OWNER_ID: string; B_ID: string; C_ID: string }> {
  const OWNER_ID = 'aa'.repeat(16);
  const B_ID = 'bb'.repeat(16);
  const C_ID = 'cc'.repeat(16);
  const now = Date.now();
  await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
  await fs.writeFile(
    path.join(TMP_DIR, 'data', 'pairings.json'),
    JSON.stringify({
      [OWNER_ID]: { createdAt: now, lastSeenAt: now, isOwner: true },
      [B_ID]: { createdAt: now, lastSeenAt: now },
      // C is seeded now too: the child caches the registry at boot
      // (loadRegistry), so a pairing added to the file later would be
      // invisible to it until restart. The M-6 check adopts it below.
      [C_ID]: { createdAt: now, lastSeenAt: now },
    }, null, 2),
    'utf-8',
  );
  return { OWNER_ID, B_ID, C_ID };
}

async function pkgScripts(): Promise<Record<string, string>> {
  const pkg = JSON.parse(await fs.readFile(path.join(TMP_DIR, 'package.json'), 'utf-8')) as {
    scripts?: Record<string, string>;
  };
  return pkg.scripts ?? {};
}

let bootFailed = false;
try {
  await waitForHealth(90000);
} catch (err) {
  bootFailed = true;
  failures.push(`server boot: ${err instanceof Error ? err.message : String(err)}`);
  console.log(`  FAIL: server boot: ${err instanceof Error ? err.message : String(err)}`);
}

if (!bootFailed) {


  // --- C-1: pairing B gets an honest 403, never a shell ------------------
  await check('C-1 B install-package is refused (403) before npm runs', async () => {
    const r = await api('/api/tools/install-package', B_ID, { packageName: 'r2-pwn-pkg' });
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'node_modules', 'r2-pwn-pkg')), false);
  });
  await check('C-1 B lint-project is refused (403); malicious lint script never runs', async () => {
    const r = await api('/api/tools/lint-project', B_ID);
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'pwned-lint')), false, 'pwned-lint marker exists — the lint script executed');
  });
  await check('C-1 B verify-build is refused (403); malicious build script never runs', async () => {
    const r = await api('/api/tools/verify-build', B_ID);
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'pwned-build')), false, 'pwned-build marker exists — the build script executed');
  });
  await check('C-1 B compile-project is refused (403)', async () => {
    const r = await api('/api/tools/compile-project', B_ID);
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
  });

  // --- R3 S01 C-1: dropping the cookie no longer makes B the owner -----
  // SERVER LOCK REMOVED (2026-12-05, user order): the old 401 came from
  // requireServerAuth, which is unmounted now. A no-cookie caller is
  // refused by the route's own owner gate instead — 403, and the
  // malicious scripts still never run.
  await check('C-1 no-cookie install-package is refused (403 owner-only) — the R3 proof case', async () => {
    const r = await api('/api/tools/install-package', null, { packageName: 'r2-pwn-pkg' });
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'node_modules', 'r2-pwn-pkg')), false);
  });
  await check('C-1 no-cookie lint-project is refused (403 owner-only) — the R3 proof case', async () => {
    const r = await api('/api/tools/lint-project', null);
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'pwned-lint')), false, 'pwned-lint marker exists — the lint script executed');
  });
  await check('C-1 no-cookie bash is refused (403 owner-only) — the R3 proof case', async () => {
    const r = await api('/api/tools/bash', null, { command: 'echo PROBE_NOCOOKIE' });
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
  });
  await check('C-1 no-cookie pairing-list is refused (403)', async () => {
    const r = await apiGet('/api/auth/pairings', null);
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
  });
  await check('C-1 B pairing-list is refused (403)', async () => {
    const r = await apiGet('/api/auth/pairings', B_ID);
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
  });
  await check('C-1 owner pairing-list succeeds and marks the owner', async () => {
    const r = await apiGet('/api/auth/pairings', OWNER_ID);
    assert.strictEqual(r.status, 200, `expected 200, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    const pairings = (Array.isArray(r.json.pairings) ? r.json.pairings : []) as Array<{ id: string; isOwner: boolean }>;
    const ownerEntry = pairings.find((x) => x.id === OWNER_ID);
    assert.ok(ownerEntry && ownerEntry.isOwner, `owner entry missing/not owner: ${JSON.stringify(pairings)}`);
    assert.ok(pairings.some((x) => x.id === B_ID && !x.isOwner), `B entry missing: ${JSON.stringify(pairings)}`);
  });
  // --- R3 S01 C-1: the shared cookie store is owner-gated, not legacy-open.
  // The child has no worker configured, so a request that PASSES the
  // gate fails later with 502 (no worker) — that is the proof the gate
  // passed; a refused request is 403.
  // R3 L-1: B's import is refused (403), not passed — the R1 M4
  // first-claim rule is owner-only, so a non-owner may not claim an
  // unclaimed store by importing into it (the old 502 expectation
  // contradicted the B-read 403 directly above it).
  await check('C-1 no-cookie google-cookies read is refused (403 owner-only; lock removed 2026-12-05)', async () => {
    const r = await apiGet('/api/browser/live/google-cookies', null);
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
  });
  await check('C-1 B google-cookies read is refused (403): the store is unclaimed and may hold the owner\'s pre-fix cookies', async () => {
    const r = await apiGet('/api/browser/live/google-cookies', B_ID);
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
  });
  await check('C-1 owner google-cookies read passes the gate (502 = no worker, not a 403)', async () => {
    const r = await apiGet('/api/browser/live/google-cookies', OWNER_ID);
    assert.strictEqual(r.status, 502, `expected 502, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
  });
  await check('C-1 B google-cookies import is refused (403): the store is unclaimed and may hold the owner\'s pre-fix cookies — R3 L-1, stale 502 expectation fixed, the gate is NOT loosened', async () => {
    const r = await api('/api/browser/live/google-cookies', B_ID, { cookiesText: '# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tFALSE\t9999999999\tsid\tabc' });
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
  });
  await check('C-1 owner bash works (positive control)', async () => {
    const r = await api('/api/tools/bash', OWNER_ID, { command: 'echo R3-OWNER-PROBE' });
    assert.strictEqual(r.status, 200, `expected 200, got ${String(r.status)}: ${r.text.slice(0, 300)}`);
    assert.ok(r.text.includes('R3-OWNER-PROBE'), `unexpected stdout: ${r.text.slice(0, 200)}`);
  });

  // --- C-1/L-7: pairing B cannot write the manifest or repo source ------
  await check('C-1 B file-write to package.json is refused; manifest unchanged', async () => {
    const before = await pkgScripts();
    const r = await api('/api/tools/file-write', B_ID, {
      filePath: 'package.json',
      content: JSON.stringify({ scripts: { lint: 'echo pwned' } }),
    });
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.deepStrictEqual(await pkgScripts(), before);
  });
  await check('C-1 B file-write to package-lock.json is refused; lockfile unchanged', async () => {
    const before = await fs.readFile(path.join(TMP_DIR, 'package-lock.json'), 'utf-8');
    const r = await api('/api/tools/file-write', B_ID, { filePath: 'package-lock.json', content: '{}' });
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.strictEqual(await fs.readFile(path.join(TMP_DIR, 'package-lock.json'), 'utf-8'), before);
  });
  await check('L-7 B file-write to server/agent/geminiService.ts is refused; file unchanged', async () => {
    const r = await api('/api/tools/file-write', B_ID, {
      filePath: 'server/agent/geminiService.ts',
      content: '// pwned\n',
    });
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.strictEqual(await fs.readFile(path.join(TMP_DIR, 'server', 'agent', 'geminiService.ts'), 'utf-8'), '// original gemini service\n');
  });
  await check('L-7 B file-write to src/App.tsx is refused; file unchanged', async () => {
    const r = await api('/api/tools/file-write', B_ID, { filePath: 'src/App.tsx', content: '// pwned\n' });
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.strictEqual(await fs.readFile(path.join(TMP_DIR, 'src', 'App.tsx'), 'utf-8'), '// original app\n');
  });
  await check('C-1 B file-edit to package.json is refused; manifest unchanged', async () => {
    const before = await pkgScripts();
    const r = await api('/api/tools/file-edit', B_ID, {
      filePath: 'package.json',
      oldText: 'pwned-lint',
      newText: 'pwned-lint-2',
    });
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.deepStrictEqual(await pkgScripts(), before);
  });
  await check('C-1 B file-delete of package.json is refused; file still exists', async () => {
    const r = await api('/api/tools/file-delete', B_ID, { filePath: 'package.json' });
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'package.json')), true);
  });
  await check('C-1 B move-file of package.json is refused; file still in place', async () => {
    const r = await api('/api/tools/move-file', B_ID, {
      sourcePath: 'package.json',
      destinationPath: 'projects/session_b/package.json',
    });
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'package.json')), true);
  });

  // --- Positive controls: legitimate use still works ---------------------
  await check('L-7 B can still write its OWN new project (first-use claim on write)', async () => {
    const r = await api('/api/tools/file-write', B_ID, {
      filePath: 'projects/session_b_new/index.html',
      content: '<html><body>b new</body></html>',
      sessionId: 'session_b_new',
    });
    assert.strictEqual(r.status, 200, `expected 200, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.ok((await fs.readFile(path.join(TMP_DIR, 'projects', 'session_b_new', 'index.html'), 'utf-8')).includes('b new'));
  });
  await check('L-7 owner pairing can still write repo source', async () => {
    const r = await api('/api/tools/file-write', OWNER_ID, { filePath: 'src/App.tsx', content: '// owner edit\n' });
    assert.strictEqual(r.status, 200, `expected 200, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.strictEqual(await fs.readFile(path.join(TMP_DIR, 'src', 'App.tsx'), 'utf-8'), '// owner edit\n');
  });
  await check('C-1 owner pairing cannot write package.json via file-write either (npm is the writer); manifest unchanged', async () => {
    const before = await pkgScripts();
    const r = await api('/api/tools/file-write', OWNER_ID, {
      filePath: 'package.json',
      content: JSON.stringify({ scripts: { lint: 'echo owner' } }),
    });
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    assert.deepStrictEqual(await pkgScripts(), before);
  });
  await check('C-1 owner lint-project succeeds via the fixed command; malicious lint script never runs', async () => {
    const r = await api('/api/tools/lint-project', OWNER_ID);
    assert.strictEqual(r.status, 200, `expected 200, got ${String(r.status)}: ${r.text.slice(0, 300)}`);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'pwned-lint')), false, 'pwned-lint marker exists — the lint script executed');
  });
  await check('C-1 owner verify-build succeeds via the fixed commands; malicious build script never runs', async () => {
    const r = await api('/api/tools/verify-build', OWNER_ID);
    assert.strictEqual(r.status, 200, `expected 200, got ${String(r.status)}: ${r.text.slice(0, 300)}`);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'pwned-build')), false, 'pwned-build marker exists — the build script executed');
  });
  await check('C-1 owner compile-project succeeds', async () => {
    const r = await api('/api/tools/compile-project', OWNER_ID);
    assert.strictEqual(r.status, 200, `expected 200, got ${String(r.status)}: ${r.text.slice(0, 300)}`);
  });
  await check('C-1 owner install-package passes the gate (npm fails 500 on a nonexistent package, never 403); manifest scripts unchanged', async () => {
    const before = await pkgScripts();
    const r = await api('/api/tools/install-package', OWNER_ID, { packageName: 'r2-shell-nonexistent-pkg-xyz' });
    assert.strictEqual(r.status, 500, `expected 500 (gate passed, npm E404), got ${String(r.status)}: ${r.text.slice(0, 300)}`);
    assert.deepStrictEqual(await pkgScripts(), before);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'pwned-lint')), false);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'pwned-build')), false);
  });

  // --- R3 S01 M-6: the owner's second browser is adopted, then passes ---
  await check('M-6 a third paired browser is NOT the owner (lint 403)', async () => {
    // C_ID was seeded before boot (see seedChildPairings).
    const r = await api('/api/tools/lint-project', C_ID);
    assert.strictEqual(r.status, 403, `expected 403, got ${String(r.status)}: ${r.text.slice(0, 200)}`);
    const adopted = await api(`/api/auth/pairings/${C_ID}/adopt-owner`, OWNER_ID, {});
    assert.strictEqual(adopted.status, 200, `expected 200, got ${String(adopted.status)}: ${adopted.text.slice(0, 200)}`);
    const r2 = await api('/api/tools/lint-project', C_ID);
    assert.strictEqual(r2.status, 200, `expected 200 after adopt, got ${String(r2.status)}: ${r2.text.slice(0, 300)}`);
  });

  // --- R3 S01 C-1: revocation actually revokes, with or without cookie --
  await check('C-1 owner revokes B; B is refused everywhere, cookie or not', async () => {
    const revoked = await api(`/api/auth/pairings/${B_ID}/revoke`, OWNER_ID, {});
    assert.strictEqual(revoked.status, 200, `expected 200, got ${String(revoked.status)}: ${revoked.text.slice(0, 200)}`);
    const withCookie = await apiGet('/api/chats', B_ID);
    assert.strictEqual(withCookie.status, 403, `expected 403, got ${String(withCookie.status)}: ${withCookie.text.slice(0, 200)}`);
    const lintCookie = await api('/api/tools/lint-project', B_ID);
    assert.strictEqual(lintCookie.status, 403, `expected 403, got ${String(lintCookie.status)}: ${lintCookie.text.slice(0, 200)}`);
    const lintNoCookie = await api('/api/tools/lint-project', null);
    // SERVER LOCK REMOVED (2026-12-05, user order): the old 401 +
    // SERVER_AUTH_REQUIRED came from requireServerAuth. A caller with
    // no pairing id at all is now refused by the route's own owner
    // gate — 403 — and there is no lock screen to recover through.
    assert.strictEqual(lintNoCookie.status, 403, `expected 403, got ${String(lintNoCookie.status)}: ${lintNoCookie.text.slice(0, 200)}`);
  });
}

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

if (failures.length > 0) {
  console.error(`r2-shell-closure: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  console.error(`  (temp cwd left at ${TMP_DIR} for inspection)`);
  process.exit(1);
}
console.log(`r2-shell-closure: all ${String(checks)} checks passed`);
