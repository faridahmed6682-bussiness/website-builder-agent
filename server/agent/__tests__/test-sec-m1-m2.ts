// SEC-M1 + SEC-M2 + SEC-M3/SEC-L2/SEC-L4/SEC-L7/SEC-L8/SEC-L10
// (full-code audit, Phase 2).
//
// SEC-M1: reserve-then-send on the direct agent path — the keyState
// reserve/refund/alreadyReserved contract the orchestrator now relies
// on. Every check is a NEGATIVE CONTROL where the finding allows it.
// SEC-M2: AQ. / freellmapi- key shapes are scrubbed by the shared regex.
// The route-level items (SEC-M3 transcribe accounting, SEC-L2 byKey
// gate, SEC-L4 0600 writes, SEC-L7 pair throttle, SEC-L8 catalog
// owner key, SEC-L10 TTS scrub) are asserted behaviourally where the
// function is reachable without booting the server, and by source
// where the code lives in an Express handler.
//
// Run: npx tsx server/agent/__tests__/test-sec-m1-m2.ts (exit 0 = pass)
// No live services: all state lives in a temp cwd; no network use.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Source files live in the repo, not the temp cwd the test chdirs into.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readRepo = (rel: string): Promise<string> => fs.promises.readFile(path.join(REPO_ROOT, rel), 'utf-8');

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-sec-m1-m2';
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

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-sec-m1-m2-'));
await fs.promises.mkdir(path.join(tmpDir, 'data'), { recursive: true });
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const keyState = await import('../keyState.ts');
const { scrubKeyMaterial, KEY_MATERIAL_RE } = await import('../keyScrub.ts');
const { routerUsageSummary } = await import('../../router/index.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}`);
  }
}

const FAKE_GROQ_KEY = `gsk_${'M'.repeat(48)}`;
const FAKE_AQ_KEY = `AQ.${'N'.repeat(40)}`;
const FAKE_FREELLM_KEY = `freellmapi-${'P'.repeat(32)}`;

// ---------------------------------------------------------------- SEC-M1
console.log('SEC-M1 — reserve-then-send (keyState contract):');
await check('reserve succeeds below the budget and consumes one use', async () => {
  keyState.setProviderDayCountForTests('groq', 0);
  assert.equal(await keyState.reserveDailyUse('groq', FAKE_GROQ_KEY), true);
  assert.equal(await keyState.providerUsesToday('groq'), 1);
});
await check('reserve fails at the budget (1000/day Groq) instead of sending past it', async () => {
  keyState.setProviderDayCountForTests('groq', 999);
  assert.equal(await keyState.reserveDailyUse('groq', FAKE_GROQ_KEY), true);
  assert.equal(await keyState.providerUsesToday('groq'), 1000);
  assert.equal(await keyState.reserveDailyUse('groq', FAKE_GROQ_KEY), false, 'must refuse once the budget is exhausted');
  assert.equal(await keyState.providerUsesToday('groq'), 1000, 'a refused reserve must not consume');
});
await check('refund restores the reservation', async () => {
  keyState.setProviderDayCountForTests('groq', 999);
  assert.equal(await keyState.reserveDailyUse('groq', FAKE_GROQ_KEY), true);
  await keyState.refundDailyUse('groq', FAKE_GROQ_KEY);
  assert.equal(await keyState.providerUsesToday('groq'), 999);
  assert.equal(await keyState.reserveDailyUse('groq', FAKE_GROQ_KEY), true, 'a refunded use is spendable again');
});
await check('recordKeySuccess with alreadyReserved counts the use exactly once', async () => {
  keyState.setProviderDayCountForTests('groq', 0);
  assert.equal(await keyState.reserveDailyUse('groq', FAKE_GROQ_KEY), true);
  await keyState.recordKeySuccess('groq', FAKE_GROQ_KEY, { alreadyReserved: true });
  assert.equal(await keyState.providerUsesToday('groq'), 1, 'reserved + alreadyReserved success must count once, not twice');
});
await check('recordKeySuccess without alreadyReserved counts the use (the pre-reserve shape)', async () => {
  keyState.setProviderDayCountForTests('groq', 0);
  await keyState.recordKeySuccess('groq', FAKE_GROQ_KEY);
  assert.equal(await keyState.providerUsesToday('groq'), 1);
});
await check('concurrent reserves at the boundary cannot both pass', async () => {
  keyState.setProviderDayCountForTests('groq', 999);
  const results = await Promise.all([
    keyState.reserveDailyUse('groq', FAKE_GROQ_KEY),
    keyState.reserveDailyUse('groq', FAKE_GROQ_KEY),
  ]);
  assert.deepEqual(results.sort(), [false, true], 'exactly one of two concurrent reserves at 999/1000 may pass');
  await keyState.refundDailyUse('groq', FAKE_GROQ_KEY);
});
await check('recordKeySuccess wrapper in apiOrchestrator forwards alreadyReserved (source)', async () => {
  const src = await readRepo('server/agent/apiOrchestrator.ts');
  assert.ok(src.includes('await recordKeySuccess(key.id, key.provider, key.apiKey, { alreadyReserved: true, count: deliveredUses }, key.googleSub ?? null)'), 'both main-loop success sites must pass alreadyReserved (R2-P2-S05-M2: with the delivered-round count)');
  assert.ok(src.includes("await recordKeySuccess('studio_primary_key', 'gemini', process.env.GEMINI_API_KEY, { alreadyReserved: true, skipSticky: true, count: fbDeliveredUses }, null)"), 'the studio fallback must record with alreadyReserved too');
  assert.ok(src.includes('persistReserveDailyUse(key.provider, key.apiKey)'), 'the main loop must reserve before sending');
  assert.ok(src.includes('persistRefundDailyUse('), 'failed attempts must refund');
});

// ---------------------------------------------------------------- SEC-M2
console.log('SEC-M2 — AQ. / freellmapi- scrub patterns:');
await check('KEY_MATERIAL_RE matches an AQ. key', () => {
  // The regex is global (/g) — .test() is stateful, so reset lastIndex.
  KEY_MATERIAL_RE.lastIndex = 0;
  assert.ok(KEY_MATERIAL_RE.test(`key=${FAKE_AQ_KEY}`), 'AQ. pattern must match');
});
await check('KEY_MATERIAL_RE matches a freellmapi- key', () => {
  KEY_MATERIAL_RE.lastIndex = 0;
  assert.ok(KEY_MATERIAL_RE.test(`key=${FAKE_FREELLM_KEY}`), 'freellmapi- pattern must match');
});
await check('scrubKeyMaterial redacts an AQ. key in an error string', () => {
  const out = scrubKeyMaterial(`Gemini 401 API key not valid: ${FAKE_AQ_KEY} end`);
  assert.ok(!out.includes(FAKE_AQ_KEY), 'the AQ. value must not survive scrubbing');
  assert.ok(!out.includes('AQ.'), 'no AQ. prefix may survive scrubbing');
});
await check('scrubKeyMaterial redacts a freellmapi- key in an error string', () => {
  const out = scrubKeyMaterial(`router 401: ${FAKE_FREELLM_KEY} end`);
  assert.ok(!out.includes(FAKE_FREELLM_KEY), 'the freellmapi- value must not survive scrubbing');
});
await check('sanitizeTestKeyError shares the regex (no drift)', async () => {
  const { sanitizeTestKeyError } = await import('../apiOrchestrator.ts');
  const out = sanitizeTestKeyError(`bad key ${FAKE_AQ_KEY} and ${FAKE_FREELLM_KEY}`, 'gemini');
  assert.ok(!out.includes(FAKE_AQ_KEY) && !out.includes(FAKE_FREELLM_KEY), 'both new shapes must be scrubbed by the test-key path too');
});

// ------------------------------------------------- SEC-M3 / SEC-L2 / others
console.log('SEC-M3 / SEC-L2 / SEC-L4 / SEC-L7 / SEC-L8 / SEC-L10 — gates:');
await check('SEC-L2: routerUsageSummary(false) hides byKey, (true) shows it', async () => {
  const hidden = await routerUsageSummary(false);
  assert.deepEqual(hidden.byKey, [], 'non-owner callers must see no per-key ledger');
  const shown = await routerUsageSummary(true);
  assert.ok(Array.isArray(shown.byKey), 'owner callers must see the per-key ledger array');
});
await check('SEC-M3: /api/voice/transcribe records + scrubs (source)', async () => {
  const src = await readRepo('server.ts');
  const i = src.indexOf("app.post('/api/voice/transcribe'");
  assert.ok(i >= 0, 'transcribe route must exist');
  const body = src.slice(i, i + 16000);
  assert.ok(body.includes("recordKeySuccess('groq'"), 'transcribe success must record key accounting');
  assert.ok(body.includes("recordKeyFailure('groq'"), 'transcribe failure must record key accounting');
  assert.ok(body.includes('scrubKeyMaterial('), 'transcribe errors must be scrubbed before reaching the client');
});
await check('SEC-L4: key-state + OAuth state files are written 0600 (source)', async () => {
  const ks = await readRepo('server/agent/keyState.ts');
  // Pass3 C20-M12: both go through atomicWriteFile({mode:0o600}),
  // which chmods the tmp file to the mode BEFORE rename (C05-M3/B20-M7)
  // — stronger than chmod-after-rename (no world-readable window).
  assert.ok(ks.includes('atomicWriteFile(KEY_STATE_FILE, JSON.stringify(file), { mode: 0o600 })'), 'key-state must write 0600 via atomicWriteFile');
  const gh = await readRepo('server/agent/githubAuth.ts');
  assert.ok(gh.includes('atomicWriteFile(STATES_FILE, JSON.stringify(obj), { mode: 0o600 })'), 'persistOAuthStates must write 0600 via atomicWriteFile');
  const af = await readRepo('server/agent/atomicFile.ts');
  assert.ok(af.includes('await fsp.chmod(tmp, mode)'), 'atomicWriteFile must chmod the tmp file to the requested mode before rename');
});
await check('SEC-L7: pair route is throttled 10/10min (source)', async () => {
  const src = await readRepo('server.ts');
  const i = src.indexOf("app.post('/api/auth/pair'");
  assert.ok(i >= 0, 'pair route must exist');
  assert.ok(src.includes('PAIR_THROTTLE_MAX = 10') && src.includes('pairThrottle'), 'a pair throttle must exist');
  assert.ok(src.slice(i, i + 3000).includes('429'), 'the pair route must answer 429 past the throttle');
});
await check('SEC-L8: catalog refresh passes the requester owner key (source)', async () => {
  const mc = await readRepo('server/agent/modelChain.ts');
  // STALE-SPELLING NOTE (2026-12-06, fix-29 persona slice): commit
  // 4f59430 threaded the signed-in account's Firebase uid (googleSub)
  // through the key paths alongside the ownerKey, so refreshCatalog now
  // takes (ownerKey, googleSub) and reads with { googleSub }. The
  // caller-scoping is unchanged in substance and fail-closed:
  // readProviderKeysFromStores passes both into isStoreKeyVisibleToOwner
  // (a uid-stamped key needs a matching googleSub; without an ownerKey
  // the JSON stores are env-only), and the refresh body never passes
  // { unfiltered: true } — the only unfiltered reads in this file are the
  // documented server-side seed in seedConfiguredProviderModels.
  // Server-side callers (boot / 24 h timer) call refreshCatalog() with
  // no requester and see env keys only. The owner-only refresh route
  // (POST /api/models/refresh) now passes the requester instead —
  // refreshCatalog(ownerKeyForPairing(...), googleSubForRequest(req)) —
  // so an owner whose keys live only in the store/Firestore pool gets
  // live discovery from on-demand refresh (fix-29 step 15).
  assert.ok(mc.includes('export function refreshCatalog(ownerKey?: string, googleSub?: string | null)'), 'refreshCatalog must take the owner key and the requester googleSub');
  assert.ok(mc.includes("listProviderKeys('gemini', ownerKey, { googleSub, envOnly: ownerKey === undefined && !googleSub })"), 'B03: refresh reads requester keys; no-identity boot/timer refresh is env-only, never unfiltered');
  const refreshStart = mc.indexOf('export function refreshCatalog(');
  assert.ok(refreshStart >= 0, 'refreshCatalog must exist');
  const refreshBody = mc.slice(refreshStart, refreshStart + 7000);
  assert.ok(!refreshBody.includes('unfiltered: true'), 'refresh must never unconditionally read the unfiltered pool');
});
await check('SEC-L10: TTS errors are scrubbed (source)', async () => {
  const src = await readRepo('server/agent/voiceTts.ts');
  assert.ok(src.includes('scrubKeyMaterial'), 'voiceTts must import the scrubber');
  assert.ok(src.includes('scrubKeyMaterial('), 'upstream TTS errors must be scrubbed');
});

// ---------------------------------------------------------------- summary
console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
