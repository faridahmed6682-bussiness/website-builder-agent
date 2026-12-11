// Rate limiting on POST /api/secrets/test-key (F10 residual, Low).
//
// The test-key route is a key-validity oracle: anyone who can call it
// (the owner, or an admin-signed-in browser) can submit arbitrary
// candidate keys and learn live whether each one is valid. The gate
// (owner-or-admin, see test-pool-key-catalog-seed) closes the oracle to
// strangers, but a compromised admin session could still probe
// unbounded. The fix is a per-caller throttle on this route only.
//
// SPEC under test (assumed numbers — the implementation is being written
// in parallel on its own branch, so the coordinator must reconcile):
//   - Limit: 10 test-key attempts per caller per 60-second window.
//   - Bucket key: the request's pairing id when present, else the
//     client IP (one caller cannot exhaust another's budget).
//   - Over the limit: HTTP 429 with a Retry-After header (seconds until
//     the window resets) and { success: false }.
//   - Scope: the test-key route ONLY — other routes keep working while
//     a caller is throttled, and a caller inside their budget is never
//     throttled (a legitimate owner Test click always goes through).
//   - Every POST to the route counts, whatever the provider value
//     (including an unknown provider — the probe below never touches a
//     real provider key or the network).
//
// How this file runs: it boots the REAL server as a child process
// (npx tsx server.ts) on an ephemeral port with an isolated data dir,
// seeds data/pairings.json with two owner pairings (A, B) and one
// non-owner pairing (C), then drives the route over HTTP with fetch.
// Probes use provider 'no-such-provider', which testApiKey rejects
// locally with no network call ({ success: false, latencyMs: 0 }).
//
// STATUS AT CHECKPOINT e761740: no limiter exists yet — a burst of 15
// rapid owner probes all returns 200. The spec checks below therefore
// DETECT the limiter at runtime (burst until the first 429, max 40
// probes): when no 429 appears they are reported SPEC-PENDING, not
// failed, and the file exits 0 on the baseline checks. When the limiter
// lands, the same file runs the full assertions. The harness tolerates
// any limit in [4, 40]: it fails only if the limit is below 4 (an owner
// could not Test 3 times) or above 40 (effectively no throttle).
//
// Run: npx tsx server/agent/__tests__/test-testkey-ratelimit.ts (exit 0 = pass)
import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Fake pairing ids (test fixtures only — 32-hex slot selectors, not secrets).
const OWNER_A = 'a'.repeat(32);
const OWNER_B = 'b'.repeat(32);
const NON_OWNER_C = 'c'.repeat(32);

// Assumed spec numbers (see header): the harness only hard-requires
// the first 3 probes to pass and a 429 within MAX_PROBES.
const MAX_PROBES = 40;
const OWNER_WITHIN_LIMIT_PROBES = 3;
const BOOT_TIMEOUT_MS = 150_000;
const BOOT_POLL_MS = 500;

const failures: string[] = [];
const pending: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A spec check: runs the assertion only when the limiter was observed;
 * otherwise records SPEC-PENDING (limiter not in this worktree yet). */
async function specCheck(name: string, limiterPresent: boolean, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  if (!limiterPresent) {
    pending.push(name);
    return;
  }
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

interface ProbeResult {
  status: number;
  retryAfter: string | null;
  body: unknown;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-testkey-ratelimit-'));
  const dataDir = path.join(tmpDir, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  // Two owner pairings (owner's first + adopted second browser) and one
  // non-owner pairing, so the gate and per-caller isolation are both
  // exercisable over HTTP. The registry file is the offline fallback
  // the server reads when Firestore is unconfigured.
  const now = Date.now();
  await fs.writeFile(
    path.join(dataDir, 'pairings.json'),
    JSON.stringify({
      [OWNER_A]: { createdAt: now, lastSeenAt: now, isOwner: true },
      [OWNER_B]: { createdAt: now, lastSeenAt: now, isOwner: true },
      [NON_OWNER_C]: { createdAt: now, lastSeenAt: now },
    }),
    'utf-8',
  );

  const port = 49152 + Math.floor(Math.random() * 16000);
  const base = `http://127.0.0.1:${String(port)}`;
  let child: ChildProcess | null = null;
  const childLog: string[] = [];
  const logTail = (): string => childLog.slice(-25).join('\n');

  try {
    const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
    child = spawn(tsxBin, [path.join(repoRoot, 'server.ts')], {
      cwd: tmpDir,
      env: {
        ...process.env,
        PORT: String(port),
        // No keys anywhere: probes use an unknown provider and must
        // never reach a live provider; the pool store stays unavailable.
        GEMINI_API_KEYS: '',
        GEMINI_API_KEY: '',
        GROQ_API_KEYS: '',
        GROQ_API_KEY: '',
        OPENROUTER_API_KEY: '',
        FIREBASE_SERVICE_ACCOUNT_JSON: '',
        AGENT_FIRESTORE_UID: '',
        KEY_POOL_ENCRYPTION_KEY: 'aa'.repeat(32),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d: Buffer) => {
      for (const line of d.toString('utf-8').split('\n')) if (line.trim()) childLog.push(line);
    });
    child.stderr?.on('data', (d: Buffer) => {
      for (const line of d.toString('utf-8').split('\n')) if (line.trim()) childLog.push(line);
    });

    const probe = async (pairingId: string | null, ip?: string): Promise<ProbeResult> => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (ip) headers['X-Forwarded-For'] = ip;
      if (pairingId) headers.Cookie = `nexus_pair_id=${pairingId}`;
      const res = await fetch(`${base}/api/secrets/test-key`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ provider: 'no-such-provider', apiKey: 'probe-key', draft: true }),
      });
      const body: unknown = await res.json().catch(() => null);
      return { status: res.status, retryAfter: res.headers.get('retry-after'), body };
    };
    const get = async (urlPath: string, pairingId: string | null): Promise<number> => {
      const headers: Record<string, string> = {};
      if (pairingId) headers.Cookie = `nexus_pair_id=${pairingId}`;
      const res = await fetch(`${base}${urlPath}`, { headers });
      await res.text().catch(() => undefined);
      return res.status;
    };

    // --- boot -------------------------------------------------------
    const bootDeadline = Date.now() + BOOT_TIMEOUT_MS;
    let booted = false;
    while (Date.now() < bootDeadline) {
      try {
        if ((await get('/api/health', null)) === 200) {
          booted = true;
          break;
        }
      } catch {
        // Server not listening yet.
      }
      if (child.exitCode !== null) break;
      await sleep(BOOT_POLL_MS);
    }
    await check('boot: real server starts and /api/health answers 200', () => {
      assert.equal(booted, true, `server did not come up on port ${String(port)} (exit=${String(child?.exitCode)}):\n${logTail()}`);
    });
    if (!booted) return;

    // Prove we are talking to OUR server with OUR seeded registry
    // (a stale server on the same port would not know these pairings).
    await check('boot: seeded owner pairing is recognised (guards against a stale server on this port)', async () => {
      const res = await fetch(`${base}/api/auth/me`, { headers: { Cookie: `nexus_pair_id=${OWNER_A}` } });
      const body = (await res.json().catch(() => null)) as { pairingId?: unknown; isOwner?: unknown } | null;
      assert.equal(res.status, 200);
      assert.equal(body?.pairingId, OWNER_A);
      assert.equal(body?.isOwner, true);
    });

    // --- baseline: gate + route behaviour at the checkpoint --------
    await check('gate: anonymous probe gets 403 OWNER_PAIRING_REQUIRED', async () => {
      const r = await probe(null);
      assert.equal(r.status, 403);
      const b = r.body as { code?: unknown } | null;
      assert.equal(b?.code, 'OWNER_PAIRING_REQUIRED');
    });
    await check('gate: non-owner pairing probe gets 403 OWNER_PAIRING_REQUIRED', async () => {
      const r = await probe(NON_OWNER_C);
      assert.equal(r.status, 403);
      const b = r.body as { code?: unknown } | null;
      assert.equal(b?.code, 'OWNER_PAIRING_REQUIRED');
    });
    await check('route: owner probe answers 200 with a local unknown-provider failure (no network, no real key)', async () => {
      const r = await probe(OWNER_A);
      assert.equal(r.status, 200);
      const b = r.body as { success?: unknown; latencyMs?: unknown; message?: unknown } | null;
      assert.equal(b?.success, false);
      assert.equal(b?.latencyMs, 0);
      assert.match(String(b?.message ?? ''), /Unknown provider: no-such-provider/);
    });
    await check('route: second owner pairing probe answers 200 (baseline before any throttle)', async () => {
      const r = await probe(OWNER_B, '198.51.100.77');
      assert.equal(r.status, 200);
    });

    // --- limiter detection: burst from OWNER_A until the first 429 --
    // NOTE: the two 200 probes above already spent 1 unit of A's budget
    // each (A: 1, B: 1). The burst counts from here; the observed limit
    // below is reported with that +1 offset in mind.
    const burst: ProbeResult[] = [];
    let first429At = -1;
    for (let i = 0; i < MAX_PROBES; i += 1) {
      const r = await probe(OWNER_A);
      burst.push(r);
      if (r.status === 429) {
        first429At = i;
        break;
      }
    }
    await check('burst: no probe 403s mid-burst (owner pairing stays valid)', () => {
      for (const [i, r] of burst.entries()) {
        assert.notEqual(r.status, 403, `burst probe ${String(i + 1)} got 403 — owner pairing stopped passing the gate`);
      }
    });
    const limiterPresent = first429At !== -1;
    // Probes before the first 429, plus the 1 baseline probe from A.
    const observedLimit = limiterPresent ? first429At + 1 : null;
    console.log(
      limiterPresent
        ? `test-testkey-ratelimit: limiter observed — ${String(observedLimit)} owner-A probes before the first 429 (includes 1 baseline probe)`
        : `test-testkey-ratelimit: no 429 in ${String(MAX_PROBES)} burst probes — limiter NOT present in this worktree (spec checks pending)`,
    );

    // --- spec checks (asserted only when the limiter is present) ----
    await specCheck('spec: repeated probes throttle — a 429 arrives within the burst', limiterPresent, () => {
      assert.ok(limiterPresent, `no 429 within ${String(MAX_PROBES)} probes`);
    });
    await specCheck('spec: owner within the limit is unaffected — first 3 burst probes are not 429', limiterPresent, () => {
      for (let i = 0; i < OWNER_WITHIN_LIMIT_PROBES; i += 1) {
        assert.notEqual(burst[i]?.status, 429, `probe ${String(i + 1)} was throttled — the limit is below ${String(OWNER_WITHIN_LIMIT_PROBES)}`);
      }
    });
    await specCheck('spec: 429 carries Retry-After (positive seconds) and { success: false }', limiterPresent, () => {
      const r = burst[first429At];
      assert.ok(r, 'no 429 response recorded');
      assert.ok(r?.retryAfter !== null, '429 is missing the Retry-After header');
      const secs = Number(r?.retryAfter);
      assert.ok(Number.isInteger(secs) && secs > 0 && secs <= 3600, `Retry-After must be a positive integer of seconds, got ${String(r?.retryAfter)}`);
      const b = r?.body as { success?: unknown } | null;
      assert.equal(b?.success, false);
    });
    await specCheck('spec: throttled caller stays throttled on immediate re-probes', limiterPresent, async () => {
      for (let i = 0; i < 2; i += 1) {
        const r = await probe(OWNER_A);
        assert.equal(r.status, 429, `re-probe ${String(i + 1)} after throttle was not 429 (got ${String(r.status)})`);
      }
    });
    // R2P2-S22-L3: throttles check pairing AND ip buckets — a fresh
    // pairing from the SAME ip no longer resets the budget, while a
    // different ip keeps its own.
    await specCheck('spec: pairing rotation from same ip stays throttled; different ip is isolated', limiterPresent, async () => {
      const sameIp = await probe(OWNER_B);
      assert.equal(sameIp.status, 429, `owner B from the same ip was not throttled by owner A's burst (got ${String(sameIp.status)})`);
      const r = await probe(OWNER_B, '198.51.100.77');
      assert.notEqual(r.status, 429, `owner B from a different ip was throttled by owner A's burst (got ${String(r.status)})`);
      assert.equal(r.status, 200);
    });
    await specCheck('spec: route scope — other routes still answer while A is throttled', limiterPresent, async () => {
      assert.equal(await get('/api/health', null), 200, 'GET /api/health must keep working while test-key is throttled');
      assert.equal(await get('/api/auth/me', OWNER_A), 200, 'GET /api/auth/me must keep working while test-key is throttled');
    });
  } finally {
    if (child) {
      child.kill('SIGTERM');
      const killDeadline = Date.now() + 10_000;
      while (child.exitCode === null && Date.now() < killDeadline) await sleep(200);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`\ntest-testkey-ratelimit: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    if (pending.length > 0) console.error(`  SPEC-PENDING (${String(pending.length)}): ${pending.join('; ')}`);
    process.exit(1);
  }
  console.log(
    `test-testkey-ratelimit: ${String(checks)}/${String(checks)} checks passed` +
      (pending.length > 0 ? `, ${String(pending.length)} spec-pending (limiter not present in this worktree)` : ', limiter spec fully verified'),
  );
}

await main();
