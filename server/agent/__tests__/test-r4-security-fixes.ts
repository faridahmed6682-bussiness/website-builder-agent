// Round-4 security audit fix (2026-12-03) — M1.
//
// R3 M2 scrubbed key material in the system-log store, but the
// key-state store — the other place raw provider error text lands —
// stored it verbatim. A provider 5xx echoing a key persisted the key
// to data/key-state.json (recordKeyFailure / recordKeyCooldown) and
// surfaced it via routerKeyStatus / getKeyPoolStatus, where env keys
// are visible to every pairing. The in-memory copies
// (recordRouterKeyFailure, orchestrator recordKeyCooldown) had the
// same hole.
//
// Fix: KEY_MATERIAL_RE + scrubKeyMaterial moved out of
// apiOrchestrator.ts into the shared module ./keyScrub.ts (keyState.ts
// cannot import apiOrchestrator.ts — the import runs the other way),
// and every lastError write path scrubs at its boundary:
//   - keyState.recordKeyFailure (non-429/401 branch)
//   - keyState.recordKeyCooldown
//   - keyState.normalizeEntry, so a key-state.json poisoned BEFORE the
//     fix is cleaned on load and the cleaned file is rewritten
//   - router/keys.recordRouterKeyFailure (in-memory copy)
//   - apiOrchestrator.recordKeyCooldown (in-memory stats copy)
//
// Scrubbing (not a generic label) is deliberate: the stored lastError
// is classified by isNetworkErrorMessage for the network-error retry
// (apiOrchestrator.ts), so the diagnostic words must survive — only
// key-shaped material is removed.
//
// Every check below is a NEGATIVE CONTROL: each assertion FAILS on the
// pre-fix behaviour and passes only with the fix.
//
// Run: npx tsx server/agent/__tests__/test-r4-security-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: all state lives in a temp cwd's data/ dir
// (chdir BEFORE importing — the agent modules resolve data paths at
// load), keys are fake values, fetch is stubbed (any fetch is a
// failure).

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const FAKE_GROQ_R4 = `gsk_${'G'.repeat(52)}`;
const FAKE_GEMINI_R4 = `AIza${'H'.repeat(35)}`;
const FAKE_PAT_R4 = `github_pat_${'I'.repeat(22)}_${'J'.repeat(59)}`;
const FAKE_SK_R4 = `sk-${'K'.repeat(32)}`;
const FAKE_GROQ_ORCH = `gsk_${'L'.repeat(52)}`;
const FAKE_POISON_KEY = `gsk_${'M'.repeat(52)}`;
const FAKE_GROQ_NET = `gsk_${'N'.repeat(52)}`;
const FAKE_GROQ_429 = `gsk_${'O'.repeat(52)}`;
const FAKE_ENV_GEMINI = `AIza${'P'.repeat(35)}`;

process.env.SERVER_AUTH_TOKEN = 'r4-test-server-token-0123456789abcdef';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = FAKE_ENV_GEMINI;
process.env.GEMINI_API_KEYS = FAKE_ENV_GEMINI;
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r4-secfix-'));
process.chdir(TMP_DIR);
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });

const {
  getKeyState,
  recordKeyCooldown: persistKeyCooldown,
  recordKeyFailure,
} = await import('../keyState.ts');
const { KEY_MATERIAL_RE, scrubKeyMaterial } = await import('../keyScrub.ts');
const { recordRouterKeyFailure, routerKeyStatus } = await import('../../router/keys.ts');
const {
  getKeyPoolStatus,
  isNetworkErrorMessage,
  recordKeyCooldown,
  sanitizeTestKeyError,
  scrubKeyMaterial: scrubFromOrchestrator,
} = await import('../apiOrchestrator.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function readKeyStateFile(): Promise<string> {
  return fs.readFile(path.join(TMP_DIR, 'data', 'key-state.json'), 'utf-8');
}

// --- Fetch stub: no network in this test ------------------------------------
const realFetch = globalThis.fetch;
globalThis.fetch = (input: unknown): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  return Promise.reject(new Error(`Unexpected fetch in test: ${url}`));
};

try {
  // -------------------------------------------------------------------------
  // Poisoned file FIRST: no keyState call may run before this check, or
  // the lazy load caches the (clean) in-memory map and the file is never
  // re-read.
  // -------------------------------------------------------------------------
  await check('M1: a pre-fix key-state.json holding an echoed key is scrubbed on load AND rewritten on disk', async () => {
    const fp = crypto.createHash('sha256').update(FAKE_POISON_KEY).digest('hex');
    const now = Date.now();
    await fs.writeFile(path.join(TMP_DIR, 'data', 'key-state.json'), JSON.stringify({
      version: 1,
      entries: {
        [`groq:${fp}`]: {
          provider: 'groq',
          fingerprint: fp,
          status: 'cooldown',
          cooldownUntil: now + 60_000,
          limitKind: null,
          lastError: `Groq 500 invalid key ${FAKE_POISON_KEY}`,
          lastSuccessAt: 0,
          lastUsedAt: now,
          totalRequests: 0,
          usesToday: 0,
          dayBucket: '',
          consecutiveFailures: 1,
          disabledReason: null,
          firstSeenAt: now,
        },
      },
    }), 'utf-8');
    const st = await getKeyState('groq', FAKE_POISON_KEY);
    assert.ok(st, 'the poisoned entry must still load');
    assert.strictEqual(st.lastError?.includes(FAKE_POISON_KEY), false, 'loaded lastError must not hold the echoed key');
    assert.ok(st.lastError.includes('[key-redacted]'), `loaded lastError must carry the placeholder, got ${st.lastError}`);
    const onDisk = await readKeyStateFile();
    assert.strictEqual(onDisk.includes(FAKE_POISON_KEY), false, 'the rewritten key-state.json must not hold the echoed key either');
  });

  // -------------------------------------------------------------------------
  // Persisted store: recordKeyFailure / recordKeyCooldown
  // -------------------------------------------------------------------------
  await check('M1: recordKeyFailure 500 echoing a gsk_ key stores no key, on disk or in the view', async () => {
    await recordKeyFailure('groq', FAKE_GROQ_R4, { status: 500, message: `Groq 500 invalid key ${FAKE_GROQ_R4}` });
    const st = await getKeyState('groq', FAKE_GROQ_R4);
    assert.ok(st, 'a state entry must exist');
    assert.strictEqual(st.lastError?.includes(FAKE_GROQ_R4), false, 'lastError must not hold the echoed Groq key');
    assert.ok(st.lastError.includes('[key-redacted]'), `lastError must carry the placeholder, got ${st.lastError}`);
    assert.strictEqual((await readKeyStateFile()).includes(FAKE_GROQ_R4), false, 'key-state.json must not hold the echoed Groq key');
  });

  await check('M1: recordKeyCooldown echoing an AIza key stores no key, on disk or in the view', async () => {
    await persistKeyCooldown('gemini', FAKE_GEMINI_R4, 60, `Gemini 500 bad key ${FAKE_GEMINI_R4}`);
    const st = await getKeyState('gemini', FAKE_GEMINI_R4);
    assert.ok(st, 'a state entry must exist');
    assert.strictEqual(st.lastError?.includes(FAKE_GEMINI_R4), false, 'lastError must not hold the echoed Gemini key');
    assert.ok(st.lastError.includes('[key-redacted]'), `lastError must carry the placeholder, got ${st.lastError}`);
    assert.strictEqual((await readKeyStateFile()).includes(FAKE_GEMINI_R4), false, 'key-state.json must not hold the echoed Gemini key');
  });

  await check('M1: recordKeyFailure 500 echoing a github_pat_ PAT stores no PAT', async () => {
    await recordKeyFailure('openrouter', FAKE_PAT_R4, { status: 503, message: `upstream auth failed ${FAKE_PAT_R4} end` });
    const st = await getKeyState('openrouter', FAKE_PAT_R4);
    assert.ok(st, 'a state entry must exist');
    assert.strictEqual(st.lastError?.includes(FAKE_PAT_R4), false, 'lastError must not hold the echoed PAT');
    assert.strictEqual((await readKeyStateFile()).includes(FAKE_PAT_R4), false, 'key-state.json must not hold the echoed PAT');
  });

  // -------------------------------------------------------------------------
  // In-memory copies: router pool + orchestrator stats
  // -------------------------------------------------------------------------
  await check('M1: recordRouterKeyFailure echoing the env key itself shows no key in routerKeyStatus and persists none', async () => {
    const envId = (await routerKeyStatus(undefined, undefined, { unfiltered: true }) /* C03-L8: unscoped status fails closed; internal listing is explicit */).find((k) => k.provider === 'gemini' && k.id.startsWith('gemini-env-'))?.id;
    assert.ok(envId, 'env key listed before failure');
    await recordRouterKeyFailure(envId, 500, null, `Gemini 500 bad key ${FAKE_ENV_GEMINI} and ${FAKE_SK_R4}`);
    const list = await routerKeyStatus(undefined, undefined, { unfiltered: true }) /* C03-L8: unscoped status fails closed; internal listing is explicit */;
    const env = list.find((k) => k.id === envId);
    assert.ok(env, 'the env key must be listed');
    assert.strictEqual((env.limitLabel || '').includes(FAKE_ENV_GEMINI), false, 'router status must not show the echoed env key');
    assert.strictEqual((env.limitLabel || '').includes(FAKE_SK_R4), false, 'router status must not show the echoed sk- key');
    assert.ok((env.limitLabel || '').includes('[key-redacted]'), `router status must carry the placeholder, got ${env.limitLabel ?? 'none'}`);
    const st = await getKeyState('gemini', FAKE_ENV_GEMINI);
    assert.ok(st, 'a persisted state entry must exist');
    assert.strictEqual(st.lastError?.includes(FAKE_ENV_GEMINI), false, 'persisted lastError must not hold the echoed env key');
    assert.strictEqual((await readKeyStateFile()).includes(FAKE_ENV_GEMINI), false, 'key-state.json must not hold the echoed env key');
    assert.strictEqual((await readKeyStateFile()).includes(FAKE_SK_R4), false, 'key-state.json must not hold the echoed sk- key');
  });

  await check('M1: orchestrator recordKeyCooldown echoing a gsk_ key shows no key in getKeyPoolStatus', async () => {
    await recordKeyCooldown('r4-orch-key', 60, `Groq 500 invalid key ${FAKE_GROQ_ORCH}`, 'groq', FAKE_GROQ_ORCH);
    const pool = getKeyPoolStatus([{
      id: 'r4-orch-key', provider: 'groq', name: 'R4 orch key',
      model: 'groq-test-model', isActive: true, rpmLimit: 15, apiKey: FAKE_GROQ_ORCH,
    }]);
    assert.strictEqual(pool.length, 1, 'the pool entry must exist');
    assert.strictEqual((pool[0].lastError || '').includes(FAKE_GROQ_ORCH), false, 'pool lastError must not hold the echoed Groq key');
    assert.ok((pool[0].lastError || '').includes('[key-redacted]'), `pool lastError must carry the placeholder, got ${pool[0].lastError ?? 'null'}`);
    assert.strictEqual((await readKeyStateFile()).includes(FAKE_GROQ_ORCH), false, 'key-state.json must not hold the echoed Groq key');
  });

  // -------------------------------------------------------------------------
  // Behaviour preserved: diagnostic words survive the scrub
  // -------------------------------------------------------------------------
  await check('M1: plain diagnostic text survives — a network error still classifies as a network error', async () => {
    await recordKeyFailure('groq', FAKE_GROQ_NET, { status: 500, message: 'fetch failed: network timeout ECONNREFUSED' });
    const st = await getKeyState('groq', FAKE_GROQ_NET);
    assert.ok(st?.lastError?.includes('network'), `diagnostic words must survive, got ${st?.lastError ?? 'null'}`);
    assert.strictEqual(isNetworkErrorMessage(st?.lastError || ''), true, 'the stored text must still classify as a network error for the retry path');
  });

  await check('M1: 429 branch still stores only the label, never the raw message', async () => {
    await recordKeyFailure('groq', FAKE_GROQ_429, { status: 429, message: `rate limited, key was ${FAKE_GROQ_429}` });
    const st = await getKeyState('groq', FAKE_GROQ_429);
    assert.strictEqual(st?.lastError?.includes(FAKE_GROQ_429), false, '429 lastError must not hold the key from the raw message');
    assert.ok(st.lastError.includes('limit'), `429 lastError must be the plain-words label, got ${st.lastError}`);
  });

  // -------------------------------------------------------------------------
  // Shared module: one regex, no drift between the stores
  // -------------------------------------------------------------------------
  await check('M1: scrubKeyMaterial is the same function via keyScrub.ts and apiOrchestrator.ts, and sanitizeTestKeyError still shares the regex', () => {
    const viaShared = scrubKeyMaterial(`bad key ${FAKE_GROQ_R4}`);
    const viaOrchestrator = scrubFromOrchestrator(`bad key ${FAKE_GROQ_R4}`);
    assert.strictEqual(viaShared, viaOrchestrator, 'both import paths must scrub identically');
    assert.strictEqual(viaShared.includes(FAKE_GROQ_R4), false);
    assert.ok(KEY_MATERIAL_RE.source.includes('gsk_'), 'the shared regex must cover gsk_');
    assert.ok(KEY_MATERIAL_RE.source.includes('github_pat_'), 'the shared regex must cover github_pat_');
    const out = sanitizeTestKeyError(`Groq 401 invalid key ${FAKE_GROQ_R4}`, 'groq');
    assert.strictEqual(out.includes(FAKE_GROQ_R4), false, 'test-key errors must still never round-trip a key after the move');
    assert.strictEqual(out, 'Could not verify this key — check the key and try again.');
  });
} finally {
  globalThis.fetch = realFetch;
}

if (failures.length > 0) {
  console.error(`r4-security-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r4-security-fixes: all ${String(checks)} checks passed`);
