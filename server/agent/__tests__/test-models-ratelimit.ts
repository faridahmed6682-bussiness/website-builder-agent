// Rate limiting on POST /api/secrets/models (Fix 2, High).
//
// The models route is the same oracle class as test-key: a caller can
// submit an arbitrary candidate key and the live /models response
// (live list vs curated fallback) reveals whether the key is valid
// (fetchLiveProviderModels sends the caller's apiKey to the provider).
// The gate (owner-only) closes the oracle to strangers, but a
// compromised owner session could still probe unbounded. The fix
// applies the SAME shared per-pairing/IP bucket as test-key
// (testKeyThrottleCheck, 10/min), checked AFTER the isOwnerRequest
// gate — non-owners still get their 403 and never consume budget.
//
// SPEC under test:
//   - Limit: 10 models attempts per caller per 60-second window
//     (shared budget with /api/secrets/test-key — one oracle budget
//     per pairing/IP across both routes).
//   - Bucket key: the request's pairing id when present, else the
//     client IP (one caller cannot exhaust another's budget).
//   - Over the limit: HTTP 429 with a Retry-After header (seconds until
//     the window resets) and { success: false }, same shape as test-key.
//   - Scope: the throttle never turns a 403 into a 429 — a non-owner
//     hammering the route still gets 403 on every probe, and other
//     routes keep working while a caller is throttled.
//
// How this file runs: it boots the REAL server as a child process
// (npx tsx server.ts) on an ephemeral port with an isolated data dir,
// seeds data/pairings.json with two owner pairings (A, B) and one
// non-owner pairing (C), then drives the route over HTTP with fetch.
// Probes use provider 'no-such-provider' with no apiKey, which
// fetchLiveProviderModels answers from the curated fallback with no
// network call and no real key ({ success: true, models: [...] }).
//
// Run: npx tsx server/agent/__tests__/test-models-ratelimit.ts (exit 0 = pass)
import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
// B24-L1: this file simulates client IPs via X-Forwarded-For; the
// runner no longer forces TRUST_PROXY for every test.
process.env.TRUST_PROXY = '1';

// Fake pairing ids (test fixtures only — 32-hex slot selectors, not secrets).
const OWNER_A = 'a'.repeat(32);
const OWNER_B = 'b'.repeat(32);
const NON_OWNER_C = 'c'.repeat(32);

// Spec numbers: the limiter is 10/min shared with test-key.
const LIMIT = 10;
const MAX_PROBES = 40;
const OWNER_WITHIN_LIMIT_PROBES = 3;
const NON_OWNER_HAMMER_PROBES = 15;
const BOOT_TIMEOUT_MS = 150_000;
const BOOT_POLL_MS = 500;

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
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
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-models-ratelimit-'));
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

  // R2-P3-S29-L2: ask the OS for a free port (listen(0)) instead of a
  // random one with no collision retry — a collision used to read as
  // "server did not come up" (or, worse, probe a stale server).
  const port = await pickFreePort();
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
        // No keys anywhere: probes use an unknown provider with no
        // apiKey and must never reach a live provider; the pool store
        // stays unavailable.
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
      const res = await fetch(`${base}/api/secrets/models`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ provider: 'no-such-provider' }),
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
    // NOTE: no early return on boot failure — that skipped the
    // summary/exit below and reported a dead server as exit 0.
    // HTTP checks are gated on booted; the boot failure still fails.
    if (booted) {

    // Prove we are talking to OUR server with OUR seeded registry
    // (a stale server on the same port would not know these pairings).
    await check('boot: seeded owner pairing is recognised (guards against a stale server on this port)', async () => {
      const res = await fetch(`${base}/api/auth/me`, { headers: { Cookie: `nexus_pair_id=${OWNER_A}` } });
      const body = (await res.json().catch(() => null)) as { pairingId?: unknown; isOwner?: unknown } | null;
      assert.equal(res.status, 200);
      assert.equal(body?.pairingId, OWNER_A);
      assert.equal(body?.isOwner, true);
    });

    // --- baseline: gate + route behaviour ---------------------------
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
    // Non-owner hammer BEFORE any owner probe: every probe must stay
    // 403 (never 429) — the gate runs before the throttle, so a
    // non-owner consumes no budget and cannot be told the throttle
    // even exists.
    await check('gate: non-owner hammer stays 403 on every probe (never 429, no budget consumed)', async () => {
      for (let i = 0; i < NON_OWNER_HAMMER_PROBES; i += 1) {
        const r = await probe(NON_OWNER_C);
        assert.equal(r.status, 403, `non-owner probe ${String(i + 1)} got ${String(r.status)} instead of 403`);
        assert.equal(r.retryAfter, null, `non-owner probe ${String(i + 1)} carried a Retry-After header — the throttle ran before the gate`);
      }
    });
    await check('route: owner probe answers 200 with the curated fallback list (no network, no real key)', async () => {
      const r = await probe(OWNER_A);
      assert.equal(r.status, 200);
      const b = r.body as { success?: unknown; provider?: unknown; models?: unknown } | null;
      assert.equal(b?.success, true);
      assert.equal(b?.provider, 'no-such-provider');
      assert.ok(Array.isArray(b?.models) && b.models.length > 0, 'models must be a non-empty array');
    });
    await check('route: second owner pairing probe answers 200 (baseline before any throttle)', async () => {
      const r = await probe(OWNER_B, '198.51.100.78');
      assert.equal(r.status, 200);
    });

    // --- limiter: burst from OWNER_A until the first 429 ------------
    // NOTE: the baseline probe above already spent 1 unit of A's
    // budget (A: 1, B: 1). The burst counts from here; the observed
    // limit below is reported with that +1 offset in mind.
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
    // Probes before the first 429, plus the 1 baseline probe from A.
    const observedLimit = first429At !== -1 ? first429At + 1 : null;
    console.log(
      first429At !== -1
        ? `test-models-ratelimit: limiter observed — ${String(observedLimit)} owner-A probes before the first 429 (includes 1 baseline probe)`
        : `test-models-ratelimit: no 429 in ${String(MAX_PROBES)} burst probes — limiter NOT present`,
    );
    await check('spec: repeated probes throttle — a 429 arrives within the burst', () => {
      assert.ok(first429At !== -1, `no 429 within ${String(MAX_PROBES)} probes`);
    });
    await check(`spec: observed limit is ${String(LIMIT)}/min (shared test-key bucket)`, () => {
      assert.equal(observedLimit, LIMIT, `expected ${String(LIMIT)} owner-A probes before the first 429, observed ${String(observedLimit)}`);
    });
    await check('spec: owner within the limit is unaffected — first 3 burst probes are not 429', () => {
      for (let i = 0; i < OWNER_WITHIN_LIMIT_PROBES; i += 1) {
        assert.notEqual(burst[i]?.status, 429, `probe ${String(i + 1)} was throttled — the limit is below ${String(OWNER_WITHIN_LIMIT_PROBES)}`);
      }
    });
    await check('spec: 429 carries Retry-After (positive seconds) and { success: false }', () => {
      const r = burst[first429At];
      assert.ok(r, 'no 429 response recorded');
      assert.ok(r?.retryAfter !== null, '429 is missing the Retry-After header');
      const secs = Number(r?.retryAfter);
      assert.ok(Number.isInteger(secs) && secs > 0 && secs <= 3600, `Retry-After must be a positive integer of seconds, got ${String(r?.retryAfter)}`);
      const b = r?.body as { success?: unknown } | null;
      assert.equal(b?.success, false);
    });
    await check('spec: throttled caller stays throttled on immediate re-probes', async () => {
      for (let i = 0; i < 2; i += 1) {
        const r = await probe(OWNER_A);
        assert.equal(r.status, 429, `re-probe ${String(i + 1)} after throttle was not 429 (got ${String(r.status)})`);
      }
    });
    // R2P2-S22-L3: pairing AND ip buckets — same-ip rotation stays
    // throttled, a different ip keeps its own budget.
    await check('spec: pairing rotation from same ip gets its own budget (A28-M1 CGNAT fairness); different ip is isolated', async () => {
      const sameIp = await probe(OWNER_B);
      assert.equal(sameIp.status, 200, `owner B from the same ip should keep its own pairing budget (got ${String(sameIp.status)})`);
      const r = await probe(OWNER_B, '198.51.100.78');
      assert.notEqual(r.status, 429, `owner B from a different ip was throttled by owner A's burst (got ${String(r.status)})`);
      assert.equal(r.status, 200);
    });
    await check('spec: gate still wins after throttle — non-owner still gets 403 (not 429) while A is throttled', async () => {
      const r = await probe(NON_OWNER_C);
      assert.equal(r.status, 403, `non-owner probe while A is throttled got ${String(r.status)} instead of 403`);
    });
    await check('spec: route scope — other routes still answer while A is throttled', async () => {
      assert.equal(await get('/api/health', null), 200, 'GET /api/health must keep working while models is throttled');
      assert.equal(await get('/api/auth/me', OWNER_A), 200, 'GET /api/auth/me must keep working while models is throttled');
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

  if (failures.length > 0) {
    console.error(`\ntest-models-ratelimit: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-models-ratelimit: ${String(checks)}/${String(checks)} checks passed, limiter spec fully verified`);
}

await main();
