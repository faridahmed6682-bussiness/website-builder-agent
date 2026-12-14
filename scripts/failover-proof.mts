// Failover proof tests — mocks/stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/failover-proof.mts
// Proves:
//  1. Live Gemini discovery feeds the catalog (fetchGeminiModels + refreshCatalog),
//     paid models excluded at ingestion, CONFIGURED ids are fallback-only.
//  2. Router with Gemini+Groq-only keys reaches Gemini (no cap exhaustion on
//     keyless OpenRouter :free skips).
//  3. Router 429 on the first Gemini model with ALL keys -> drops to the next
//     Gemini model, same-model key rotation first (both keys tried on model 1).
//  4. nextAfterFailure returns the entry AFTER the failed model, not the first
//     same-tier entry.
//  5. recordRouterKeyFailure honours an HTTP-date Retry-After (parseRetryAfter,
//     not parseInt -> NaN -> 65 s floor).
//  6. Key-test HTML guard: parseJsonSafe returns null for an HTML body and the
//     Bengali SERVER_WAKING_MESSAGE is shown instead of the raw SyntaxError.
//  7. normalizeModelName accepts a live-discovered Gemini id.
//  8. Orchestrator all-keys-429 rule (shouldDropGeminiModel).
//  9-16. Unified persisted key-state store (failover Phase 2): success
//     survives a simulated restart; 401 parks 24 h as 'limited' at the
//     keyState level (recordKeyFailure) — the router disables the key
//     permanently until enableKey (Phase 4A); 429 RPD
//     parks until midnight Pacific; 429 RPM honours max(65, Retry-After);
//     a corrupt key-state file is preserved and the store starts empty;
//     the same key value via two pool ids is ONE entry (keyState level,
//     router level, and orchestrator rehydrate level).
// 17-22. Pre-send daily budgets (failover Phase 3): provider defaults
//     (gemini 500 / groq 1000 / openrouter 50 per day); a key at budget is
//     skipped by the router (listRouterKeys + routeChatCompletion never
//     sends on it) and by the orchestrator (selectBestKey after rehydrate);
//     an under-budget key is still selected by both paths and one success
//     bumps 499 to 500 so the check flips to over; the budget resets when
//     the Pacific dayBucket rolls over; over-budget state survives a
//     simulated restart.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// --- Isolation (R2-P3-S29 pattern, same as visual-qa-proof) ----------------
// Server modules pin data/ (keyState, modelChain, usage, chats, ...),
// projects/ and .secrets.json from process.cwd() at import time. Running
// from the repo root made this proof read AND write the checkout's
// accumulated runtime state: prior suite runs share fake keys, so
// data/key-state.json can accumulate counters at a provider's daily
// budget and gate this proof's keys out (the visual-qa / reviewer-gate
// poisoning). Chdir to a fresh tmp dir BEFORE importing any server
// module (and before computing any cwd-relative backup path) so every
// state file starts empty and lands in tmp, never in the repo.
// data/ and projects/ are deliberately NOT linked in — they are the
// state being isolated from.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'failover-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- key-state backup -------------------------------------------------------
// The proof's router tests now persist fake-key state to data/key-state.json
// (failover Phase 2 wiring). Back it up up front and restore at the end so
// the proof never leaves fake state behind — or clobbers real state.
const KEY_STATE_PATH = path.resolve(process.cwd(), 'data/key-state.json');
const KEY_STATE_DIR = path.dirname(KEY_STATE_PATH);
let keyStateBackup: Buffer | null = null;
let keyStateExisted = false;
try {
  keyStateBackup = await fs.readFile(KEY_STATE_PATH);
  keyStateExisted = true;
} catch { /* no key-state file yet */ }
const corruptBefore = new Set(
  (await fs.readdir(KEY_STATE_DIR).catch(() => [] as string[])).filter((f) => f.startsWith('key-state.json.corrupt-')),
);
async function restoreKeyStateBackup(): Promise<void> {
  try {
    if (keyStateExisted && keyStateBackup) {
      await fs.mkdir(KEY_STATE_DIR, { recursive: true });
      await fs.writeFile(KEY_STATE_PATH, keyStateBackup);
    } else {
      await fs.rm(KEY_STATE_PATH, { force: true });
    }
    // Remove any .corrupt-* files this proof run created.
    const after = await fs.readdir(KEY_STATE_DIR).catch(() => [] as string[]);
    for (const f of after) {
      if (f.startsWith('key-state.json.corrupt-') && !corruptBefore.has(f)) {
        await fs.rm(path.join(KEY_STATE_DIR, f), { force: true }).catch(() => {});
      }
    }
  } catch { /* best-effort cleanup */ }
}

// --- router-keys backup (Phase 5 tests) -------------------------------------
// The Phase 5 tests add fake dashboard keys via addRouterKey, which writes
// data/router-keys.json (the real file may hold real keys). Back it up up
// front and restore at the end so the proof never leaves fake keys behind
// — or clobbers the real dashboard key list.
const ROUTER_KEYS_PATH = path.resolve(process.cwd(), 'data/router-keys.json');
let routerKeysBackup: Buffer | null = null;
let routerKeysExisted = false;
try {
  routerKeysBackup = await fs.readFile(ROUTER_KEYS_PATH);
  routerKeysExisted = true;
} catch { /* no router-keys file yet */ }
async function restoreRouterKeysBackup(): Promise<void> {
  try {
    if (routerKeysExisted && routerKeysBackup) {
      await fs.mkdir(KEY_STATE_DIR, { recursive: true });
      await fs.writeFile(ROUTER_KEYS_PATH, routerKeysBackup);
    } else {
      await fs.rm(ROUTER_KEYS_PATH, { force: true });
    }
  } catch { /* best-effort cleanup */ }
}

// --- router-usage backup ----------------------------------------------------
// routeChatCompletion records usage per served model and persists it to
// data/router-usage.json on a 5 s debounce (server/router/index.ts
// saveUsageSoon). Back it up up front and restore at the end so the proof
// never leaves fake usage behind — or clobbers the real dashboard Usage
// tab (the same pattern as scripts/failover-p9a-proof.mts).
const ROUTER_USAGE_PATH = path.resolve(process.cwd(), 'data/router-usage.json');
let routerUsageBackup: Buffer | null = null;
let routerUsageExisted = false;
try {
  routerUsageBackup = await fs.readFile(ROUTER_USAGE_PATH);
  routerUsageExisted = true;
} catch { /* no router-usage file yet */ }
async function restoreRouterUsageBackup(): Promise<void> {
  try {
    if (routerUsageExisted && routerUsageBackup) {
      await fs.mkdir(KEY_STATE_DIR, { recursive: true });
      await fs.writeFile(ROUTER_USAGE_PATH, routerUsageBackup);
    } else {
      await fs.rm(ROUTER_USAGE_PATH, { force: true });
    }
  } catch { /* best-effort cleanup */ }
}

// Restore every real file this proof touches. The router's usage write is
// debounced 5 s, so wait it out FIRST — otherwise the pending write can
// land after the restore and re-pollute the real file with fake usage.
async function restoreAll(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 6000));
  await restoreKeyStateBackup();
  await restoreRouterKeysBackup();
  await restoreRouterUsageBackup();
}

// M2: run-all-tests kills this proof with SIGTERM on timeout, which skips
// finally blocks — run the same restore, then exit non-zero.
process.once('SIGTERM', () => {
  void restoreAll().finally(() => process.exit(1));
});

// --- Fake keys (obviously not real) ---------------------------------------
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE,AIzaFAKEKEYTWO';
process.env.GROQ_API_KEYS = 'gsk_FAKEGROQKEY';
// No OpenRouter keys on purpose: the old 5-attempt cap died skipping :free models.
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

const calls: Array<{ url: string; model?: string; key?: string }> = [];

// --- Global fetch stub -----------------------------------------------------
const realFetch = globalThis.fetch;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const stubFetch: typeof fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
  const bodyModel = isRecord(body) && typeof body.model === 'string' ? body.model : undefined;
  const auth = new Headers(init?.headers).get('authorization') ?? '';
  const key = auth.replace(/^Bearer /, '');
  calls.push({ url, model: bodyModel, key: key.slice(0, 12) });

  // Catalog discovery
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?')) {
    return Promise.resolve(new Response(JSON.stringify({ models: [
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-argon', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-1.5-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url === 'https://openrouter.ai/api/v1/models') {
    return Promise.resolve(new Response(JSON.stringify({ data: [
      { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', context_length: 100000 },
      { id: 'google/gemma-4-31b-it:free', context_length: 100000 },
      { id: 'baidu/ernie-5.5-flash:free', context_length: 100000 },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }

  // Provider chat completions (router path): 429 for gemini-4-hydrogen on
  // BOTH fake keys, success on gemini-3.8-flash.
  if (url.includes('generativelanguage.googleapis.com/v1beta/openai/chat/completions')) {
    if (bodyModel === 'gemini-4-hydrogen') {
      return Promise.resolve(new Response(JSON.stringify({ error: { message: 'Quota exceeded for quota metric generate_requests_per_minute_per_project', code: 429 } }),
        { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '30' } }));
    }
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'ok from ' + String(bodyModel) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url.includes('api.groq.com')) {
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'groq ok' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url.includes('openrouter.ai/api/v1/chat/completions')) {
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'or ok' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error('Unexpected fetch: ' + url));
};
globalThis.fetch = stubFetch;

const { refreshCatalog, getChainForTask, nextAfterFailure, isModelExcluded, nextMidnightPacificMs } =
  await import('../server/agent/modelChain.ts');
const { routeChatCompletion, KEYS_UNSELECTABLE_CODE } = await import('../server/router/index.ts');
const { recordRouterKeyFailure, listRouterKeys, routerKeyStatus, hasAnyRouterKey, addRouterKey, removeRouterKey } =
  await import('../server/router/keys.ts');
const { parseJsonSafe, SERVER_WAKING_MESSAGE } =
  await import('../src/components/SecretsModal.tsx');
const { normalizeModelName, shouldDropGeminiModel, rehydrateKeyStats, getKeyPoolStatus, selectBestKey, recordKeySuccess: orchRecordKeySuccess } = await import('../server/agent/apiOrchestrator.ts');
const {
  getKeyState, listKeyStates, isKeyUsable,
  recordKeySuccess: ksSuccess, recordKeyFailure: ksFailure,
  disableKey, enableKey,
  setProjectId, getProjectId, projectUsesToday,
  resetKeyStateCacheForTests, keyFingerprint,
  dailyBudgetFor, isOverDailyBudget, isKeyOverDailyBudget, pacificDayString,
} = await import('../server/agent/keyState.ts');

let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  PASS ${name}`); };

// 1. Live Gemini discovery --------------------------------------------------
// M1: the try/finally that restores the backups starts HERE, not at
// section 9 — sections 1-8 already mutate real state (routeChatCompletion
// records usage, recordRouterKeyFailure parks a fake 429), and an assert
// that throws there must still restore the real files.
try {
const counts = await refreshCatalog();
console.log('catalog counts:', JSON.stringify(counts));
ok('live Gemini fetch ingested (geminiLive=3, argon/1.5/embedding dropped)', () => {
  assert.equal(counts.geminiLive, 3);
  assert.equal(isModelExcluded('gemini-4-argon'), true);
});
ok('catalog has live Gemini ids, no argon, no ernie', () => {
  const coding = getChainForTask('coding', 'gemini', 12).map((e) => e.model);
  console.log('  gemini coding chain:', coding.join(', '));
  assert.ok(coding.includes('gemini-4-hydrogen'));
  assert.ok(coding.includes('gemini-3.8-flash'));
  assert.ok(!coding.some((m) => /argon|ernie|1\.5/.test(m)));
  assert.equal(coding[0], 'gemini-4-hydrogen'); // Hydrogen still first (score 95)
});
ok('CONFIGURED ids are fallback-only when live fetch succeeds', () => {
  // gemini-2.5-pro is in CONFIGURED_FREE_MODELS but NOT in the live stub list.
  const ids = getChainForTask('coding', 'gemini', 20).map((e) => e.model);
  assert.ok(!ids.includes('gemini-2.5-pro'), '2.5-pro must not seed when live list exists');
});

// 4. nextAfterFailure --------------------------------------------------------
ok('nextAfterFailure returns the entry AFTER the failed model', () => {
  const chain = getChainForTask('coding', undefined, 12);
  const first = chain[0].model;
  const next = nextAfterFailure(first, 'coding');
  assert.ok(next && next.model !== first, `next after ${first} must differ, got ${String(next?.model)}`);
  const idx = chain.findIndex((e) => e.model === first);
  const nextIdx = chain.findIndex((e) => e.model === next.model);
  assert.ok(nextIdx > idx, `next (${String(nextIdx)}) must come after failed (${String(idx)}) in chain`);
});

// 2+3. Router failover -------------------------------------------------------
calls.length = 0;
const result = await routeChatCompletion({
    unfiltered: true,
  model: 'auto:smart',
  messages: [{ role: 'user', content: 'build a landing page' }],
  stream: false,
});
const servedText = await result.response.text();
console.log('  served model:', result.model, '| provider:', result.provider, '| key:', result.keyName);
console.log('  provider calls:', calls.filter((c) => c.model).map((c) => `${String(c.model)}@${String(c.key)}`).join(' | '));
ok('router reaches a keyed provider despite keyless OpenRouter :free models in catalog', () => {
  // C03-M3: both Gemini keys are parked by the Hydrogen 429s, so the
  // parked-only Flash model defers behind the healthy Groq key
  // instead of burning sends on parked keys.
  assert.equal(result.provider, 'groq');
  assert.ok(!result.model.endsWith(':free'));
});
ok('all keys tried on model 1 before dropping to model 2 (same-model rotation)', () => {
  const hydrogenCalls = calls.filter((c) => c.model === 'gemini-4-hydrogen');
  assert.equal(hydrogenCalls.length, 2, `expected 2 keys tried on hydrogen, got ${String(hydrogenCalls.length)}`);
  // C03-M3: next served model is the healthy-key Groq model; Flash
  // (parked keys only) is deferred, not attempted on parked keys.
  assert.equal(result.model, 'openai/gpt-oss-120b');
  assert.ok(servedText.includes('groq ok'));
});

// 5. HTTP-date Retry-After ----------------------------------------------------
// (STEP 16 (d): selectRouterKey was deleted as dead production code; the
// proof picks its key from the real rotation list, listRouterKeys().)
const geminiKeys = await listRouterKeys('gemini', { unfiltered: true });
const key = geminiKeys[0];
assert.ok(key, 'expected a gemini key');
const httpDate = new Date(Date.now() + 300_000).toUTCString(); // 300 s out
await recordRouterKeyFailure(key.id, 429, httpDate, 'rate limit');
const status = (await routerKeyStatus(undefined, undefined, { unfiltered: true }) /* C03-L8: unscoped status fails closed; internal listing is explicit */).find((k) => k.id === key.id);
assert.ok(status, 'expected routerKeyStatus entry for key');
console.log('  key cooldown retryInSec for HTTP-date Retry-After (300s):', status.retryInSec);
ok('HTTP-date Retry-After honoured (~300 s, not the 65 s floor)', () => {
  assert.ok(typeof status.retryInSec === 'number' && status.retryInSec > 200 && status.retryInSec <= 300,
    `expected ~300 s, got ${String(status.retryInSec)}`);
});

// 6. Key-test HTML guard -------------------------------------------------------
{
  const html = new Response('<!DOCTYPE html><html><body>waking up</body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html' } });
  assert.equal(await parseJsonSafe(html), null);
  const json = new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
  assert.deepEqual(await parseJsonSafe(json), { success: true });
  passed++; console.log('  PASS parseJsonSafe returns null for an HTML wake-up page');
}
ok('Bengali waking message says the key was NOT checked', () => {
  assert.ok(SERVER_WAKING_MESSAGE.includes('এখনো যাচাই হয়নি'));
  assert.ok(!/Unexpected token|DOCTYPE/i.test(SERVER_WAKING_MESSAGE));
});

// 7. normalizeModelName ---------------------------------------------------------
ok('normalizeModelName accepts a live-discovered Gemini id', () => {
  assert.equal(normalizeModelName('gemini', 'gemini-3.8-flash'), 'gemini-3.8-flash');
  assert.equal(normalizeModelName('gemini', 'gemini-4-hydrogen'), 'gemini-4-hydrogen');
});

// 8. Orchestrator all-keys-429 rule -------------------------------------------
ok('shouldDropGeminiModel: false until every key 429s, true once all have', () => {
  const all = new Set(['k1', 'k2', 'k3']);
  assert.equal(shouldDropGeminiModel(new Set(['k1']), all), false);
  assert.equal(shouldDropGeminiModel(new Set(['k1', 'k2']), all), false);
  assert.equal(shouldDropGeminiModel(new Set(['k1', 'k2', 'k3']), all), true);
  assert.equal(shouldDropGeminiModel(new Set(), new Set()), false);
});

// 9-16. Unified persisted key-state store (failover Phase 2) ------------------
// Fake keys only. The real data/key-state.json (if any) was backed up at the
// top of this script and is restored in the finally below, so the proof
// never leaves fake state behind.
const KS_ONE = 'AIzaFAKEKEYSTATEONE';
const KS_401 = 'AIzaFAKEKEYSTATE401';
const KS_RPD = 'gsk_FAKEKEYSTATERPD';
const KS_RPM = 'AIzaFAKEKEYSTATERPM';
const KS_SHARED = 'AIzaFAKEKEYSTATESHARED';
const KS_ORCH = 'AIzaFAKEKEYSTATEORCH';
  // 9. persist -> simulated restart -> state survives
  await ksSuccess('gemini', KS_ONE);
  await ksSuccess('gemini', KS_ONE);
  let s = await getKeyState('gemini', KS_ONE);
  assert.ok(s && s.totalRequests === 2 && s.usesToday === 2 && s.status === 'live');
  resetKeyStateCacheForTests(); // simulated restart: drop the in-memory cache
  s = await getKeyState('gemini', KS_ONE);
  ok('keyState: success persists across a simulated restart', () => {
    assert.ok(s && s.totalRequests === 2 && s.usesToday === 2 && s.status === 'live',
      `expected 2 requests / live after reload, got ${JSON.stringify(s && { totalRequests: s.totalRequests, usesToday: s.usesToday, status: s.status })}`);
  });

  // 10. 401 -> status 'disabled' PERMANENTLY (A20 M91, deliberate:
  // recordKeyFailure used to park 24 h as 'limited' and revive the
  // dead key; the way back is enableKey() / a successful testApiKey
  // via reenableIfDisabled, never a later turn success). The 24 h
  // park value is still recorded as cooldownUntil (INVALID_KEY_PARK_MS).
  const t401Before = Date.now();
  await ksFailure('gemini', KS_401, { status: 401 });
  const s401 = await getKeyState('gemini', KS_401);
  const usable401 = await isKeyUsable('gemini', KS_401);
  ok("keyState: 401 disables permanently with the invalid-key label (A20 M91)", () => {
    assert.ok(s401);
    assert.equal(s401.status, 'disabled');
    assert.equal(s401.lastError, 'Invalid API key — check the key');
    assert.ok(s401.cooldownUntil >= t401Before + 24 * 3600 * 1000 - 5000, `cooldownUntil ${String(s401.cooldownUntil)} too early`);
    assert.ok(s401.cooldownUntil <= Date.now() + 24 * 3600 * 1000 + 5000, `cooldownUntil ${String(s401.cooldownUntil)} too late`);
    assert.equal(usable401, false);
  });

  // 11. 429 RPD -> cooldownUntil == next midnight Pacific
  const expectedMidnight = nextMidnightPacificMs();
  await ksFailure('groq', KS_RPD, { status: 429, message: 'Quota exceeded for quota metric generate_requests_per_day_per_project' });
  const sRpd = await getKeyState('groq', KS_RPD);
  console.log('  RPD cooldownUntil vs midnight Pacific:', sRpd?.cooldownUntil, 'vs', expectedMidnight);
  ok('keyState: 429 RPD parks until midnight Pacific', () => {
    assert.ok(sRpd);
    assert.equal(sRpd.status, 'limited');
    assert.equal(sRpd.limitKind, 'rpd');
    assert.ok(Math.abs(sRpd.cooldownUntil - expectedMidnight) < 2000,
      `cooldownUntil ${String(sRpd.cooldownUntil)} != midnight Pacific ${String(expectedMidnight)}`);
  });

  // 12. 429 RPM -> max(65, Retry-After) seconds (Retry-After 30 -> 65 s floor)
  const tRpmBefore = Date.now();
  await ksFailure('gemini', KS_RPM, { status: 429, retryAfter: '30', message: 'Quota exceeded for quota metric generate_requests_per_minute_per_project' });
  const sRpm = await getKeyState('gemini', KS_RPM);
  ok('keyState: 429 RPM honours max(65, Retry-After)', () => {
    assert.ok(sRpm);
    assert.equal(sRpm.status, 'cooldown');
    assert.equal(sRpm.limitKind, 'rpm');
    assert.ok(sRpm.cooldownUntil >= tRpmBefore + 64_000 && sRpm.cooldownUntil <= tRpmBefore + 67_000,
      `cooldownUntil ${String(sRpm.cooldownUntil)} not ~65 s out`);
  });

  // 13. corrupt key-state file -> preserved + empty store + no crash
  await fs.writeFile(KEY_STATE_PATH, '{not json!!!', 'utf-8');
  resetKeyStateCacheForTests();
  const afterCorrupt = await listKeyStates();
  const corruptFiles = (await fs.readdir(KEY_STATE_DIR))
    .filter((f) => f.startsWith('key-state.json.corrupt-') && !corruptBefore.has(f));
  console.log('  corrupt backup file(s):', corruptFiles.join(', ') || '(none)');
  ok('keyState: corrupt file is preserved, store starts empty, no crash', () => {
    assert.equal(afterCorrupt.length, 0);
    assert.ok(corruptFiles.length >= 1, 'expected a preserved .corrupt-* file');
  });

  // 14. same key value via two different ids maps to ONE state entry
  await ksSuccess('gemini', KS_SHARED);
  await ksSuccess('gemini', KS_SHARED);
  const sharedFp = keyFingerprint(KS_SHARED);
  const sharedEntries = (await listKeyStates()).filter((e) => e.fingerprint === sharedFp);
  ok('keyState: same value via two ids is ONE entry', () => {
    assert.equal(sharedEntries.length, 1, `expected 1 entry for ${sharedFp.slice(0, 12)}, got ${String(sharedEntries.length)}`);
    assert.equal(sharedEntries[0].totalRequests, 2);
  });
  // Router level: a failure recorded under the router-pool id for
  // AIzaFAKEKEYONE lands in the store under the same value — still one entry.
  const routerGemini = await listRouterKeys('gemini', { unfiltered: true });
  const rkOne = routerGemini.find((k) => k.key === 'AIzaFAKEKEYONE');
  assert.ok(rkOne, 'expected AIzaFAKEKEYONE in the router pool');
  await recordRouterKeyFailure(rkOne.id, 429, '120', 'rate limit');
  const rkState = await getKeyState('gemini', 'AIzaFAKEKEYONE');
  const rkEntries = (await listKeyStates()).filter((e) => e.fingerprint === keyFingerprint('AIzaFAKEKEYONE'));
  ok('router failure persists to the unified store under the key value', () => {
    assert.ok(rkState && rkState.status === 'cooldown' && rkState.cooldownUntil > Date.now());
    assert.equal(rkEntries.length, 1);
  });

  // 15. orchestrator cold start: an RPD park recorded in the store is still
  // a park after the in-memory stats are cold — both ids sharing the value.
  await ksFailure('gemini', KS_ORCH, { status: 429, message: 'Quota exceeded for quota metric generate_requests_per_day_per_project' });
  resetKeyStateCacheForTests(); // cold store: rehydrate must read from disk
  const orchKeys = [
    { id: 'orch-test-a', provider: 'gemini' as const, name: 'orch a', apiKey: KS_ORCH, model: 'gemini-4-hydrogen', isActive: true, rpmLimit: 15 },
    { id: 'orch-test-b', provider: 'gemini' as const, name: 'orch b', apiKey: KS_ORCH, model: 'gemini-4-hydrogen', isActive: true, rpmLimit: 15 },
  ];
  await rehydrateKeyStats(orchKeys);
  const orchStatus = getKeyPoolStatus(orchKeys);
  const expectedMidnight2 = nextMidnightPacificMs();
  ok('orchestrator rehydrate: RPD park survives restart, both ids parked', () => {
    assert.equal(orchStatus.length, 2);
    for (const st of orchStatus) {
      assert.equal(st.status, 'cooldown');
      assert.equal(st.limitKind, 'rpd');
      assert.ok(st.dailyResetAt && Math.abs(st.dailyResetAt - expectedMidnight2) < 2000,
        `dailyResetAt ${String(st.dailyResetAt)} != midnight Pacific ${String(expectedMidnight2)}`);
    }
  });
  // 17-21. Pre-send daily budgets (failover Phase 3) ----------------------
  // Helper: set a fake key's usesToday/dayBucket directly in
  // data/key-state.json — reaching the 500/day Gemini budget via 500
  // recordKeySuccess calls would be 500 atomic file writes — then drop
  // the in-memory cache so the next read reloads from disk. Reads the
  // current file first so earlier fake entries survive.
  async function setUsesToday(provider: string, apiKey: string, usesToday: number, dayBucket?: string, projectId?: string): Promise<void> {
    const bucket = dayBucket ?? pacificDayString();
    let file: { version: 1; entries: Record<string, unknown> } = { version: 1, entries: {} };
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(KEY_STATE_PATH, 'utf-8'));
      if (isRecord(parsed) && isRecord(parsed.entries)) {
        file = { version: 1, entries: parsed.entries };
      }
    } catch { /* start empty */ }
    const fp = keyFingerprint(apiKey);
    const now = Date.now();
    file.entries[`${provider}:${fp}`] = {
      provider, fingerprint: fp, status: 'live', cooldownUntil: 0, limitKind: null,
      lastError: null, lastSuccessAt: now, lastUsedAt: now,
      totalRequests: usesToday, usesToday, dayBucket: bucket,
      consecutiveFailures: 0, disabledReason: null, firstSeenAt: now,
      ...(projectId ? { projectId } : {}),
    };
    await fs.writeFile(KEY_STATE_PATH, JSON.stringify(file, null, 2), 'utf-8');
    resetKeyStateCacheForTests();
  }
  const yesterdayPacific = pacificDayString(Date.now() - 24 * 3600 * 1000);
  const KS_P3_OVER = 'AIzaFAKEKEYP3OVER';
  const KS_P3_UNDER = 'AIzaFAKEKEYP3UNDER';
  const KS_P3_EDGE = 'AIzaFAKEKEYP3EDGE';
  const KS_P3_ROLL = 'AIzaFAKEKEYP3ROLL';
  const KS_P3_RESTART = 'AIzaFAKEKEYP3RESTART';

  // 17. Defaults + the pure check (no store needed).
  ok('dailyBudget: provider defaults are gemini 500 / groq 1000 / openrouter 50 per day', () => {
    assert.equal(dailyBudgetFor('gemini'), 500);
    assert.equal(dailyBudgetFor('groq'), 1000);
    assert.equal(dailyBudgetFor('openrouter'), 50);
    assert.equal(dailyBudgetFor('unknown-provider'), undefined);
    assert.equal(isOverDailyBudget('gemini', 500, pacificDayString()), true);
    assert.equal(isOverDailyBudget('gemini', 499, pacificDayString()), false);
    assert.equal(isOverDailyBudget('gemini', 500, yesterdayPacific), false);
    assert.equal(isOverDailyBudget('unknown-provider', 99999, pacificDayString()), false);
  });

  // 18. Router: a key at budget is skipped by listRouterKeys AND never
  // sent on by routeChatCompletion (the other key serves instead).
  await setUsesToday('gemini', 'AIzaFAKEKEYONE', 500);
  const geminiAtBudget = await listRouterKeys('gemini', { unfiltered: true });
  ok('dailyBudget: router listRouterKeys skips a key at its daily budget', () => {
    assert.ok(!geminiAtBudget.some((k) => k.key === 'AIzaFAKEKEYONE'), 'AIzaFAKEKEYONE at 500/500 must be skipped');
    assert.ok(geminiAtBudget.some((k) => k.key === 'AIzaFAKEKEYTWO'), 'AIzaFAKEKEYTWO under budget must stay');
  });
  calls.length = 0;
  const budgetResult = await routeChatCompletion({
      unfiltered: true,
    model: 'auto:smart',
    messages: [{ role: 'user', content: 'budget check' }],
    stream: false,
  });
  const budgetText = await budgetResult.response.text();
  console.log('  budget-run provider calls:', calls.filter((c) => c.model).map((c) => `${String(c.model)}@${String(c.key)}`).join(' | '));
  ok('dailyBudget: router never sends on an at-budget key', () => {
    assert.ok(!calls.some((c) => (c.key || '').startsWith('AIzaFAKEKEYO')), `no call may use AIzaFAKEKEYONE, got ${JSON.stringify(calls)}`);
    // C03-M3: AIzaFAKEKEYTWO is still parked from the earlier
    // Hydrogen 429, so parked-only Gemini models defer behind the
    // healthy Groq key; the at-budget key is never sent either way.
    assert.equal(budgetResult.provider, 'groq');
    assert.ok(budgetText.includes('groq ok'));
  });

  // 19. Orchestrator: selectBestKey skips an at-budget key after rehydrate,
  // and returns null when the whole pool is at budget.
  await setUsesToday('gemini', KS_P3_OVER, 500);
  await setUsesToday('gemini', KS_P3_UNDER, 10);
  const p3Keys = [
    { id: 'p3-over', provider: 'gemini' as const, name: 'p3 over', apiKey: KS_P3_OVER, model: 'gemini-4-hydrogen', isActive: true, rpmLimit: 15 },
    { id: 'p3-under', provider: 'gemini' as const, name: 'p3 under', apiKey: KS_P3_UNDER, model: 'gemini-4-hydrogen', isActive: true, rpmLimit: 15 },
  ];
  await rehydrateKeyStats(p3Keys);
  ok('dailyBudget: orchestrator selectBestKey skips an at-budget key', () => {
    const picked = selectBestKey(p3Keys);
    assert.ok(picked.key && picked.key.id === 'p3-under', `expected p3-under, got ${String(picked.key?.id)}`);
  });
  ok('dailyBudget: orchestrator returns no key when the whole pool is at budget', () => {
    assert.equal(selectBestKey([p3Keys[0]]).key, null);
  });

  // 20. Under budget is still selected by both paths; one success bumps
  // 499 to 500 and the check flips to over (the budget check sees
  // recordKeySuccess bumps).
  await setUsesToday('gemini', 'AIzaFAKEKEYONE', 499);
  const geminiUnder = await listRouterKeys('gemini', { unfiltered: true });
  ok('dailyBudget: a key under budget is still selected (router)', () => {
    assert.ok(geminiUnder.some((k) => k.key === 'AIzaFAKEKEYONE'), 'AIzaFAKEKEYONE at 499/500 must stay');
  });
  await setUsesToday('gemini', KS_P3_EDGE, 499);
  assert.equal(await isKeyOverDailyBudget('gemini', KS_P3_EDGE), false);
  const edgeKeys = [
    { id: 'p3-edge', provider: 'gemini' as const, name: 'p3 edge', apiKey: KS_P3_EDGE, model: 'gemini-4-hydrogen', isActive: true, rpmLimit: 15 },
  ];
  await rehydrateKeyStats(edgeKeys);
  ok('dailyBudget: a key under budget is still selected (orchestrator)', () => {
    const picked = selectBestKey(edgeKeys);
    assert.ok(picked.key && picked.key.id === 'p3-edge', `expected p3-edge, got ${String(picked.key?.id)}`);
  });
  await ksSuccess('gemini', KS_P3_EDGE);
  const overAfterBump = await isKeyOverDailyBudget('gemini', KS_P3_EDGE);
  await rehydrateKeyStats(edgeKeys);
  ok('dailyBudget: one success bumps 499 to 500 and both paths then skip it', () => {
    assert.equal(overAfterBump, true, '499 + 1 success must read as over budget');
    assert.equal(selectBestKey(edgeKeys).key, null, 'orchestrator must skip it after rehydrate');
  });

  // 21. Rollover: yesterday's 500 uses do not count today (both paths),
  // and a success after the rollover counts from 1, not 501.
  await setUsesToday('gemini', 'AIzaFAKEKEYONE', 500, yesterdayPacific);
  const geminiRolled = await listRouterKeys('gemini', { unfiltered: true });
  ok('dailyBudget: Pacific day rollover resets the budget (router)', () => {
    assert.ok(geminiRolled.some((k) => k.key === 'AIzaFAKEKEYONE'), 'yesterday 500/500 must not count today');
  });
  await setUsesToday('gemini', KS_P3_ROLL, 500, yesterdayPacific);
  const rollKeys = [
    { id: 'p3-roll', provider: 'gemini' as const, name: 'p3 roll', apiKey: KS_P3_ROLL, model: 'gemini-4-hydrogen', isActive: true, rpmLimit: 15 },
  ];
  await rehydrateKeyStats(rollKeys);
  ok('dailyBudget: Pacific day rollover resets the budget (orchestrator)', () => {
    const picked = selectBestKey(rollKeys);
    assert.ok(picked.key && picked.key.id === 'p3-roll', `expected p3-roll, got ${String(picked.key?.id)}`);
  });
  await orchRecordKeySuccess('p3-roll', 'gemini', KS_P3_ROLL);
  const rolledState = await getKeyState('gemini', KS_P3_ROLL);
  ok('dailyBudget: a success after rollover counts from 1, not 501', () => {
    assert.ok(rolledState);
    assert.equal(rolledState.usesToday, 1, `expected usesToday 1, got ${String(rolledState.usesToday)}`);
    assert.equal(rolledState.dayBucket, pacificDayString());
  });

  // 22. Restart: over-budget state on disk still skips the key on both
  // paths after the in-memory cache is dropped.
  // 23. Phase 4 gate fix: an all-disabled pool fails the no-key gate.
  // 24-26. Project-unit budgets (failover Phase 5, router side): two Gemini
  //     keys in one project share one 500/day budget (combined uses decide,
  //     both skipped); unlabeled keys are distinct units; a project label
  //     survives a simulated restart and shows on the RouterKey.
  await setUsesToday('gemini', 'AIzaFAKEKEYONE', 500);
  await setUsesToday('gemini', KS_P3_RESTART, 500);
  assert.equal(await isKeyOverDailyBudget('gemini', 'AIzaFAKEKEYONE'), true);
  assert.equal(await isKeyOverDailyBudget('gemini', KS_P3_RESTART), true);
  resetKeyStateCacheForTests(); // simulated restart: drop the in-memory cache
  const geminiAfterRestart = await listRouterKeys('gemini', { unfiltered: true });
  const restartKeys = [
    { id: 'p3-restart', provider: 'gemini' as const, name: 'p3 restart', apiKey: KS_P3_RESTART, model: 'gemini-4-hydrogen', isActive: true, rpmLimit: 15 },
  ];
  await rehydrateKeyStats(restartKeys);
  ok('dailyBudget: over-budget state survives a simulated restart (both paths)', () => {
    assert.ok(!geminiAfterRestart.some((k) => k.key === 'AIzaFAKEKEYONE'), 'AIzaFAKEKEYONE must still be skipped after reload');
    assert.equal(selectBestKey(restartKeys).key, null, 'orchestrator must still skip it after rehydrate from disk');
  });
  // 23. Phase 4 gate fix: an all-disabled pool fails the no-key gate and
  // routeChatCompletion throws the honest KEYS_UNSELECTABLE error
  // (R2-P2-S23-L2: keys exist but none is selectable — NO_PROVIDER_KEYS
  // is only for a truly empty pool; not the misleading "no live model"
  // fallthrough); re-enabling one key passes
  // the gate again. (AIzaFAKEKEYONE is over budget from test 22, so the
  // re-enable control uses AIzaFAKEKEYTWO, which is under budget.)
  await disableKey('gemini', 'AIzaFAKEKEYONE', 'gate test disable');
  await disableKey('gemini', 'AIzaFAKEKEYTWO', 'gate test disable');
  await disableKey('groq', 'gsk_FAKEGROQKEY', 'gate test disable');
  const { registerPairing: registerFailoverOwner } = await import('../server/agent/pairingRegistry.ts');
  registerFailoverOwner('failover-proof-owner');
  const gateAllDisabled = await hasAnyRouterKey(undefined, 'failover-proof-owner');
  ok('gate: all-disabled pool fails hasAnyRouterKey', () => {
    assert.equal(gateAllDisabled, false, 'disabled pool must fail the gate');
  });
  let gateErr: unknown = null;
  try {
    await routeChatCompletion({ unfiltered: true, model: 'auto:smart', messages: [{ role: 'user', content: 'gate check' }], stream: false });
  } catch (e) { gateErr = e; }
  const hasCode = (e: unknown): e is { code: unknown } =>
    typeof e === 'object' && e !== null && 'code' in e;
  ok('gate: all-disabled pool throws KEYS_UNSELECTABLE from routeChatCompletion', () => {
    assert.ok(gateErr, 'expected routeChatCompletion to throw');
    assert.ok(hasCode(gateErr), 'expected the thrown error to carry a code');
    assert.equal(gateErr.code, KEYS_UNSELECTABLE_CODE, `expected code ${KEYS_UNSELECTABLE_CODE}, got ${String(gateErr.code)}`);
  });
  await enableKey('gemini', 'AIzaFAKEKEYTWO');
  const gateOneLive = await hasAnyRouterKey(undefined, 'failover-proof-owner');
  ok('gate: re-enabling one key passes hasAnyRouterKey again', () => {
    assert.equal(gateOneLive, true, 'one live key must pass the gate');
  });

  // 24-26. Project-unit budgets (failover Phase 5, router side) -----------
  // Fake dashboard keys, added via addRouterKey with project labels (the
  // router-keys.json backup at the top of this script is restored in the
  // finally below, and the keys are removed again at the end of test 26).
  const P5_SAME_A = 'AIzaFAKEKEYP5SAMEA';
  const P5_SAME_B = 'AIzaFAKEKEYP5SAMEB';
  const P5_DIFF = 'AIzaFAKEKEYP5DIFF';
  const P5_UNLAB_A = 'AIzaFAKEKEYP5UNLABA';
  const P5_UNLAB_B = 'AIzaFAKEKEYP5UNLABB';
  const P5_LABEL = 'AIzaFAKEKEYP5LABEL';
  const p5Ids: string[] = [];

  // 24. Two Gemini keys in ONE project share one 500/day budget: 300 + 200
  // combined uses = 500, so BOTH are skipped by listRouterKeys even though
  // neither key alone is at budget; a third key in a different project,
  // under budget, stays selectable.
  p5Ids.push((await addRouterKey('gemini', P5_SAME_A, 'proj-alpha')).id);
  p5Ids.push((await addRouterKey('gemini', P5_SAME_B, 'proj-alpha')).id);
  p5Ids.push((await addRouterKey('gemini', P5_DIFF, 'proj-beta')).id);
  await setUsesToday('gemini', P5_SAME_A, 300, undefined, 'proj-alpha');
  await setUsesToday('gemini', P5_SAME_B, 200, undefined, 'proj-alpha');
  await setUsesToday('gemini', P5_DIFF, 10, undefined, 'proj-beta');
  const p5Combined = await projectUsesToday('gemini', P5_SAME_A);
  const p5CombinedB = await projectUsesToday('gemini', P5_SAME_B);
  // R3 L1: listRouterKeys is fail-closed without an owner — this proof is
  // a server-internal caller, so it passes the explicit { unfiltered: true }
  // escape hatch (the same flag server-side catalog reads use).
  const p5Gemini = await listRouterKeys('gemini', { unfiltered: true });
  ok('projectBudget: two keys in one project at 300+200 combined are BOTH skipped', () => {
    assert.equal(p5Combined, 500, `expected project total 500 for key A, got ${String(p5Combined)}`);
    assert.equal(p5CombinedB, 500, `expected project total 500 for key B, got ${String(p5CombinedB)}`);
    assert.ok(!p5Gemini.some((k) => k.key === P5_SAME_A), 'proj-alpha key A at combined 500 must be skipped');
    assert.ok(!p5Gemini.some((k) => k.key === P5_SAME_B), 'proj-alpha key B at combined 500 must be skipped');
    assert.ok(p5Gemini.some((k) => k.key === P5_DIFF), 'proj-beta key under budget must stay');
  });

  // 25. Unlabeled keys are distinct units: one at 500 does not block the
  // other (each unlabeled key is its own project unit).
  p5Ids.push((await addRouterKey('gemini', P5_UNLAB_A)).id);
  p5Ids.push((await addRouterKey('gemini', P5_UNLAB_B)).id);
  await setUsesToday('gemini', P5_UNLAB_A, 500);
  await setUsesToday('gemini', P5_UNLAB_B, 0);
  const p5UnlabAUses = await projectUsesToday('gemini', P5_UNLAB_A);
  const p5UnlabBUses = await projectUsesToday('gemini', P5_UNLAB_B);
  const p5Unlab = await listRouterKeys('gemini', { unfiltered: true });
  ok('projectBudget: unlabeled keys are distinct units (500 on one does not block the other)', () => {
    assert.equal(p5UnlabAUses, 500, `expected 500 uses for the unlabeled key at budget, got ${String(p5UnlabAUses)}`);
    assert.equal(p5UnlabBUses, 0, `expected 0 uses for the other unlabeled key, got ${String(p5UnlabBUses)}`);
    assert.ok(!p5Unlab.some((k) => k.key === P5_UNLAB_A), 'unlabeled key at 500 must be skipped');
    assert.ok(p5Unlab.some((k) => k.key === P5_UNLAB_B), 'unlabeled key at 0 must stay');
  });

  // 26. A project label survives a simulated restart and shows on the
  // RouterKey (listRouterKeys populates projectId from the unified store).
  p5Ids.push((await addRouterKey('gemini', P5_LABEL, 'proj-gamma')).id);
  // Label via the contract function directly, then a simulated restart.
  await setProjectId('gemini', P5_LABEL, 'proj-gamma');
  const p5LabelBefore = await getProjectId('gemini', P5_LABEL);
  resetKeyStateCacheForTests(); // simulated restart: drop the in-memory cache
  const p5LabelAfter = await getProjectId('gemini', P5_LABEL);
  const p5LabelKey = (await listRouterKeys('gemini', { unfiltered: true })).find((k) => k.key === P5_LABEL);
  ok('projectBudget: project label survives a simulated restart and shows on the RouterKey', () => {
    assert.equal(p5LabelBefore, 'proj-gamma', `expected label proj-gamma before restart, got ${String(p5LabelBefore)}`);
    assert.equal(p5LabelAfter, 'proj-gamma', `label must survive a reload from disk, got ${String(p5LabelAfter)}`);
    assert.ok(p5LabelKey, 'expected the labelled key in the router pool');
    assert.equal(p5LabelKey.projectId, 'proj-gamma', `RouterKey must carry its project label, got ${String(p5LabelKey.projectId)}`);
  });
  for (const id of p5Ids) await removeRouterKey(id);
} finally {
  await restoreAll();
}

globalThis.fetch = realFetch;
console.log(`\nFAILOVER PROOF: ${String(passed)} checks passed, 0 failed.`);
