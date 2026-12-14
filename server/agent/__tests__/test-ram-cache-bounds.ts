// RAM Wave 2 S10 — cache bounding (R05 caches + R13 buffers).
//
// Run: npx tsx server/agent/__tests__/test-ram-cache-bounds.ts
// Exit 0 on pass, non-zero on failure.
//
// Temp cwd, stubbed fetch, no live keys/services. Each check is a
// negative control for one bounding win:
//   W1 retained tsc/project-check fingerprints are sha256 (64 chars,
//      equality-only) and retained tsc output is tail-capped.
//   W2 the five add-only maps are FIFO-capped / self-deleting
//      (compileVerdicts, compileFailureTracking,
//      projectCheckGenerations, liveCapChains,
//      legacyAdoptionAttemptedPairings — the last is source-pinned,
//      it lives in server.ts module scope).
//   W3 systemLogs message/details truncate at store; keyStats
//      lastError caps at 120 chars like its persisted twin.
//   W4 catalog admission caps (count + id length) and capped catalog
//      fetch bodies (modelChain refresh + picker); oauthStates count
//      cap; throttle-map hard caps (source-pinned, server.ts scope).

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ram-cache-bounds-'));
process.chdir(tmp);
fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });

// No provider keys / cloud stores in this process: catalog refresh
// must run purely against the fetch stub below.
for (const key of Object.keys(process.env)) {
  if (/^(GEMINI|GROQ|OPENROUTER|FREE_LLM|FIREBASE|AGENT_FIRESTORE|GOOGLE_APPLICATION)/.test(key)) {
    delete process.env[key];
  }
}

// Seed an over-cap persisted OAuth-states file BEFORE importing
// githubAuth (its load is lazy, on first mint/consume).
{
  const states: Record<string, { expiry: number; pairingId: null }> = {};
  for (let i = 0; i < 1500; i++) {
    states[`seeded-state-${String(i)}`] = { expiry: Date.now() + 600_000 + i, pairingId: null };
  }
  fs.writeFileSync(path.join(tmp, 'data', 'github-oauth-states.json'), JSON.stringify(states));
}

const gemini = await import('../geminiService.ts');
const projectCheck = await import('../projectTypeCheck.ts');
const browserWorker = await import('../browserWorker.ts');
const orchestrator = await import('../apiOrchestrator.ts');
const modelChain = await import('../modelChain.ts');
const githubAuth = await import('../githubAuth.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks++;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

// --- W1: hashed retained fingerprints + capped tsc output -------------
await check('W1 tsc cache retains sha256 fingerprint + tail-capped output', () => {
  const rawFingerprint = `file-list:${'src/a.ts|'.repeat(5000)}`;
  const bigOutput = `${'x'.repeat(200_000)}TAIL-MARKER`;
  gemini.setTscRunCacheForTests('/tmp/ram-s10-tsc', { fingerprint: rawFingerprint, success: false, output: bigOutput });
  const entry = gemini.tscRunCacheEntryForTests('/tmp/ram-s10-tsc');
  assert.ok(entry, 'entry must be retained');
  assert.equal(entry.fingerprint, crypto.createHash('sha256').update(rawFingerprint).digest('hex'));
  assert.equal(entry.fingerprint.length, 64);
  assert.ok(entry.output.length <= gemini.TSC_RUN_CACHE_MAX_OUTPUT_CHARS, `output ${String(entry.output.length)} over cap`);
  assert.ok(entry.output.endsWith('TAIL-MARKER'), 'the tail (where failures live) is kept');
  gemini.clearTscRunCache();
});

await check('W1 project-check cache retains sha256 fingerprint, hit still hits', async () => {
  const dir = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'proj', dependencies: {} }));
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const x: number = 1;\n');
  projectCheck.clearProjectCheckCache();
  const first = await projectCheck.checkProjectImportsAndTypes(dir);
  assert.equal(first.ok, true, `clean project must pass: ${JSON.stringify(first.issues)}`);
  const retained = projectCheck.projectCheckCacheFingerprintForTests(dir);
  assert.ok(retained && /^[0-9a-f]{64}$/.test(retained), `retained fingerprint must be sha256 hex, got ${String(retained)}`);
  const second = await projectCheck.checkProjectImportsAndTypes(dir);
  assert.equal(second.ok, true);
  assert.equal(projectCheck.projectCheckCacheFingerprintForTests(dir), retained, 'unchanged files keep the same retained hash');
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const x: number = "nope";\n');
  const third = await projectCheck.checkProjectImportsAndTypes(dir);
  assert.equal(third.ok, false, 'edited file must miss the cache and surface the type error');
  assert.notEqual(projectCheck.projectCheckCacheFingerprintForTests(dir), retained);
});

// --- W2: FIFO caps on the add-only maps -------------------------------
await check('W2 compileVerdicts FIFO-capped, re-record refreshes, expired deleted on read', () => {
  gemini.clearCompileVerdicts();
  const cap = gemini.COMPILE_VERDICTS_MAX_ENTRIES;
  for (let i = 0; i < cap; i++) {
    gemini.recordCompileVerdict(`s${String(i)}`, { ok: true, typeErrors: false, atMs: Date.now() });
  }
  assert.equal(gemini.compileVerdictCountForTests(), cap);
  gemini.recordCompileVerdict('s0', { ok: false, typeErrors: true, atMs: Date.now() });
  gemini.recordCompileVerdict('s-overflow', { ok: true, typeErrors: false, atMs: Date.now() });
  assert.equal(gemini.compileVerdictCountForTests(), cap, 'size stays at cap');
  assert.ok(gemini.getLastCompileVerdict('s0'), 're-recorded session survives eviction');
  assert.equal(gemini.getLastCompileVerdict('s1'), null, 'oldest untouched session evicted');
  gemini.recordCompileVerdict('s-expired', { ok: false, typeErrors: true, atMs: Date.now() - gemini.COMPILE_VERDICT_TTL_MS - 1 });
  const before = gemini.compileVerdictCountForTests();
  assert.equal(gemini.getLastCompileVerdict('s-expired'), null, 'expired verdict reads as absent');
  assert.equal(gemini.compileVerdictCountForTests(), before - 1, 'expired verdict deleted on read');
  gemini.clearCompileVerdicts();
});

await check('W2 compileFailureTracking FIFO-capped', () => {
  gemini.clearCompileFailureTracking();
  const cap = gemini.COMPILE_FAILURE_TRACKING_MAX_ENTRIES;
  for (let i = 0; i < cap; i++) {
    assert.equal(gemini.noteCompileFailure(`/tmp/ram-s10-p${String(i)}`, 'err'), false);
  }
  assert.equal(gemini.compileFailureTrackingCountForTests(), cap);
  gemini.noteCompileFailure('/tmp/ram-s10-p0', 'err2'); // refresh p0
  gemini.noteCompileFailure('/tmp/ram-s10-overflow', 'err');
  assert.equal(gemini.compileFailureTrackingCountForTests(), cap, 'size stays at cap');
  assert.equal(gemini.noteCompileFailure('/tmp/ram-s10-p0', 'err2'), true, 'refreshed project still tracked');
  assert.equal(gemini.noteCompileFailure('/tmp/ram-s10-p1', 'err'), false, 'evicted project reads as new');
  gemini.clearCompileFailureTracking();
});

await check('W2 projectCheckGenerations FIFO-capped', () => {
  const cap = projectCheck.PROJECT_CHECK_GENERATIONS_MAX_ENTRIES;
  for (let i = 0; i < cap + 5; i++) {
    projectCheck.invalidateProjectCheckCache(path.join(tmp, `gen-${String(i)}`));
  }
  assert.equal(projectCheck.projectCheckGenerationsCountForTests(), cap, 'size stays at cap');
  assert.equal(projectCheck.projectCheckGenerationForTests(path.join(tmp, 'gen-0')), 0, 'oldest generation evicted');
  assert.equal(projectCheck.projectCheckGenerationForTests(path.join(tmp, `gen-${String(cap + 4)}`)), 1, 'newest generation retained');
});

await check('W2 liveCapChains self-delete on settle, order preserved', async () => {
  const order: number[] = [];
  const run = browserWorker.runSerializedByOwnerForTests;
  const a = run('owner-a', async () => { await new Promise((r) => setTimeout(r, 10)); order.push(1); });
  const b = run('owner-a', async () => { order.push(2); });
  assert.ok(browserWorker.liveCapChainCountForTests() >= 1, 'chain retained while in flight');
  await Promise.all([a, b]);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(order, [1, 2], 'same-owner work stays serialised');
  assert.equal(browserWorker.liveCapChainCountForTests(), 0, 'settled chain self-deletes');
});

// --- W3: log truncation + lastError cap -------------------------------
await check('W3 systemLogs message/details truncated at store', () => {
  orchestrator.clearSystemLogs();
  orchestrator.addSystemLog({
    level: 'error',
    category: 'execution',
    message: 'm'.repeat(10_000),
    details: 'd'.repeat(20_000),
  });
  const [entry] = orchestrator.getSystemLogs();
  assert.equal(entry.message.length, orchestrator.SYSTEM_LOG_MESSAGE_MAX_CHARS);
  assert.equal(entry.details?.length, orchestrator.SYSTEM_LOG_DETAILS_MAX_CHARS);
  orchestrator.clearSystemLogs();
});

await check('W3 keyStats lastError capped at 120 chars', async () => {
  await orchestrator.recordKeyCooldown('ram-s10-key', 60, 'e'.repeat(500));
  const key: Parameters<typeof orchestrator.getKeyPoolStatus>[0][number] = {
    id: 'ram-s10-key', provider: 'gemini', name: 'k', apiKey: 'unused', model: 'm', isActive: true, rpmLimit: 10,
  };
  const [status] = orchestrator.getKeyPoolStatus([key]);
  assert.equal(status.lastError?.length, orchestrator.KEY_STATS_LAST_ERROR_MAX_CHARS);
});

// --- W4: catalog admission + capped bodies ----------------------------
const realFetch = globalThis.fetch;
await check('W4 oversized catalog body refused, catalog not wiped', async () => {
  globalThis.fetch = (input: unknown) => {
    const url = String(input);
    if (url.includes('openrouter')) {
      return Promise.resolve(new Response('x'.repeat(modelChain.CATALOG_FETCH_MAX_BYTES + 1024), { status: 200 }));
    }
    return Promise.resolve(new Response('{}', { status: 503 }));
  };
  try {
    const counts = await modelChain.refreshCatalog();
    assert.equal(counts.openrouter, 0, 'oversized OpenRouter body admits nothing');
    assert.equal(counts.total, modelChain.catalogStatus().total);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('W4 catalog admission caps count + id length', async () => {
  const ids = Array.from({ length: modelChain.CATALOG_MAX_ENTRIES + 500 }, (_, i) => `vendor/model-${String(i)}:free`);
  ids.push(`${'a'.repeat(modelChain.CATALOG_MAX_ID_LENGTH + 50)}:free`);
  globalThis.fetch = (input: unknown) => {
    const url = String(input);
    if (url.includes('openrouter')) {
      return Promise.resolve(new Response(
        JSON.stringify({ data: ids.map((id) => ({ id, context_length: 1000 })) }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ));
    }
    return Promise.resolve(new Response('{}', { status: 503 }));
  };
  try {
    const counts = await modelChain.refreshCatalog();
    assert.ok(counts.total <= modelChain.CATALOG_MAX_ENTRIES, `catalog ${String(counts.total)} over cap`);
    assert.equal(counts.openrouter, counts.total, 'only admitted ids are counted');
    const listed = modelChain.listCatalogIds();
    assert.ok(listed.every((id) => id.length <= modelChain.CATALOG_MAX_ID_LENGTH), 'no over-length id admitted');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('W4 picker fetch body capped, normal live list still served', async () => {
  globalThis.fetch = () => Promise.resolve(new Response(
    'x'.repeat(modelChain.CATALOG_FETCH_MAX_BYTES + 1024), { status: 200 },
  ));
  try {
    const fallback = await orchestrator.fetchLiveProviderModels('openrouter');
    assert.ok(fallback.length > 0, 'oversized picker body falls back to curated list');
    assert.ok(fallback.every((m) => !m.id.startsWith('vendor/')), 'no live id from the oversized body');
  } finally {
    globalThis.fetch = realFetch;
  }
  globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({
    data: [{ id: 'vendor/live-one:free', name: 'Live One', pricing: { prompt: '0', completion: '0' } }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  try {
    const live = await orchestrator.fetchLiveProviderModels('openrouter');
    assert.ok(live.some((m) => m.id === 'vendor/live-one:free'), 'normal live list still served');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('W4 oauthStates count-capped on load + mint', async () => {
  // Load capped the 1500 seeded states at the max; minting at the
  // global cap refuses instead of evicting another flow (A28-M5).
  await assert.rejects(githubAuth.newOAuthState('a'.repeat(32)), /busy|Too many/);
  assert.ok(
    githubAuth.oauthStateCountForTests() <= githubAuth.OAUTH_STATES_MAX_ENTRIES,
    `oauth states ${String(githubAuth.oauthStateCountForTests())} over cap`,
  );
  assert.equal(await githubAuth.consumeOAuthState('seeded-state-0'), true, 'seeded state consumable');
  const state = await githubAuth.newOAuthState('a'.repeat(32));
  assert.equal(await githubAuth.consumeOAuthState(state), true, 'freshly minted state still consumable');
});

// --- server.ts-scope caps (source pins) -------------------------------
await check('W2/W4 legacy-adoption + throttle hard caps wired in server.ts', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const serverText = fs.readFileSync(path.join(repoRoot, 'server.ts'), 'utf-8');
  assert.ok(serverText.includes('LEGACY_ADOPTION_ATTEMPTED_MAX_ENTRIES = 1000'), 'legacy adoption cap constant');
  assert.ok(
    serverText.includes('legacyAdoptionAttemptedPairings.size > LEGACY_ADOPTION_ATTEMPTED_MAX_ENTRIES'),
    'legacy adoption set evicts past the cap',
  );
  const guardsText = fs.readFileSync(path.join(repoRoot, 'server', 'agent', 'auditPass1Guards.ts'), 'utf-8');
  assert.ok(guardsText.includes('constructor(maxEntries: number = 5000)'), 'throttle hard-cap constant');
  assert.ok(serverText.includes('new SlidingWindowBuckets()'), 'throttles use bounded sliding-window buckets');
  // Pass2 B28 / Pass3 C28: dualThrottleKeys builds the pair+ip keys
  // (owner: pairing only; unregistered: ip only) and dualThrottleCheck
  // / apiGuard commit them through the bounded buckets.
  assert.ok(serverText.includes('return { keys: [pairKey, ipKey], maxima: [max, max * 3] };'), 'dual pairing+ip throttle wired');
  assert.ok(serverText.includes('return buckets.check(keys, maxima, windowMs, Date.now(), cost);'), 'dual throttle commits through bounded buckets');
});

if (failures.length) {
  console.error(`FAIL (${String(failures.length)}/${String(checks)}):\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`PASS: test-ram-cache-bounds ${String(checks)}/${String(checks)}`);
