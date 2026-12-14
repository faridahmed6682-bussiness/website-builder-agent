// Failover Phase 9c proof — lease exclusivity drill (429-drill).
// Run: npx tsx scripts/failover-p9c-proof.mts
// Fake keys only, no network (global fetch stub). The real
// data/key-state.json (if any) is backed up up front and restored at the
// end, following the scripts/failover-proof.mts pattern, so the drill
// never leaves fake state behind.
//
// Proves (lease API already committed in server/agent/keyState.ts):
//  1. leaseKey gives holder-A the key; a second lease by holder-B fails;
//     getKeyLease reports holder-A.
//  2. releaseKey by a non-holder is a no-op — the lease stays with A.
//  3. listRouterKeys excludes a leased key.
//  4. assignDistinctKeys never assigns a leased key.
//  5. routeChatCompletion with the leased key pinned (from holder-B)
//     falls through to another key instead of serving on the leased one.
//  6. After holder-A releases, the key is selectable again
//     (listRouterKeys + assignDistinctKeys).
//  7. After release, a pinned route serves on the key again.
//
// NOTE — integration: the lease-exclusion behaviour (checks 3-5) lives
// in the p6b/p6c branches; on a base without them these checks fail and
// are reported as known failures. On the integrated branch they must all
// pass. Unlike the other proofs this drill records failures per check
// and keeps going (instead of aborting on the first assert), then exits
// non-zero listing exactly which checks failed, so missing behaviour is
// documented rather than hidden.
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'failover-p9c-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- key-state backup -------------------------------------------------------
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

// --- router-usage backup ----------------------------------------------------
// routeChatCompletion records usage and persists it to
// data/router-usage.json on a 5 s debounce (server/router/index.ts
// saveUsageSoon). The route calls are near the end of this drill, so the
// write usually never lands before the process exits — but on a slow or
// loaded machine it can, and with no backup there is no restore. Back it
// up and settle the debounce before restoring (the failover-p9a pattern).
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
  await restoreRouterUsageBackup();
}

// M2: run-all-tests kills this proof with SIGTERM on timeout, which skips
// finally blocks — run the same restore, then exit non-zero.
process.once('SIGTERM', () => {
  void restoreAll().finally(() => process.exit(1));
});

// --- Fake keys (obviously not real) ---------------------------------------
// Only labels are ever printed — key values never appear in output.
const LEASED_KEY = 'AIzaFAKELEASEKEYONE';
const SPARE_KEY = 'AIzaFAKELEASEKEYTWO';
const HOLDER_A = 'holder-A';
const HOLDER_B = 'holder-B';
process.env.GEMINI_API_KEYS = `${LEASED_KEY},${SPARE_KEY}`;
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

type KeyLabel = 'leased' | 'spare' | 'other';
const calls: Array<{ url: string; model: string; keyLabel: KeyLabel }> = [];

// --- Global fetch stub -----------------------------------------------------
const realFetch = globalThis.fetch;
globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const auth = new Headers(init?.headers).get('Authorization') ?? '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  let model = '';
  if (typeof init?.body === 'string') {
    const parsed: unknown = JSON.parse(init.body);
    if (typeof parsed === 'object' && parsed !== null && 'model' in parsed && typeof parsed.model === 'string') {
      model = parsed.model;
    }
  }
  const keyLabel: KeyLabel = bearer === LEASED_KEY ? 'leased' : bearer === SPARE_KEY ? 'spare' : 'other';
  calls.push({ url, model, keyLabel });

  // Catalog discovery
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?')) {
    return Promise.resolve(new Response(JSON.stringify({ models: [
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url === 'https://openrouter.ai/api/v1/models') {
    return Promise.resolve(new Response(JSON.stringify({ data: [
      { id: 'google/gemma-4-31b-it:free', context_length: 100000 },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }

  // Provider chat completions: every Gemini call succeeds, so whichever
  // key the router tries first is the key that serves — the drill detects
  // lease violations by which key label served, not by an error.
  if (url.includes('generativelanguage.googleapis.com/v1beta/openai/chat/completions')) {
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'ok from ' + model } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error('Unexpected fetch: ' + url));
};

const { refreshCatalog } = await import('../server/agent/modelChain.ts');
const { routeChatCompletion } = await import('../server/router/index.ts');
const { listRouterKeys } = await import('../server/router/keys.ts');
const { assignDistinctKeys, parallelBuildLeaseHolder } = await import('../server/agent/parallelBuild.ts');
const { leaseKey, releaseKey, getKeyLease } = await import('../server/agent/keyState.ts');
const { registerPairing } = await import('../server/agent/pairingRegistry.ts');
registerPairing('p9c-proof-owner');

await refreshCatalog();

// --- Check harness: record failures per check, keep going -------------------
let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    failures.push(name);
    console.log(`  FAIL ${name} — ${reason}`);
  }
}

try {
  // Router ids for the two fake keys, captured BEFORE the lease (a leased
  // key is excluded from listRouterKeys once exclusion lands, so its id
  // cannot be looked up afterwards).
  const beforeLease = await listRouterKeys('gemini', { unfiltered: true });
  const leasedEntry = beforeLease.find((k) => k.key === LEASED_KEY);
  const spareEntry = beforeLease.find((k) => k.key === SPARE_KEY);
  assert.ok(leasedEntry, 'expected the leased fake key in the router pool before leasing');
  assert.ok(spareEntry, 'expected the spare fake key in the router pool before leasing');
  const leasedId = leasedEntry.id;
  const spareId = spareEntry.id;
  console.log(`  router pool before lease: ${String(beforeLease.length)} gemini keys (leased + spare present)`);

  // 1. Lease acquisition is exclusive at the store level.
  await check('leaseKey: holder-A acquires, holder-B is refused, getKeyLease reports A', async () => {
    assert.equal(await leaseKey('gemini', LEASED_KEY, HOLDER_A), true, 'holder-A must acquire the lease');
    const lease = await getKeyLease('gemini', LEASED_KEY);
    assert.ok(lease, 'expected a live lease after acquiring');
    assert.equal(lease.holder, HOLDER_A);
    assert.equal(await leaseKey('gemini', LEASED_KEY, HOLDER_B), false, 'holder-B must be refused while A holds the lease');
  });

  // 2. Only the holder may release.
  await check('releaseKey: a non-holder release is a no-op, the lease stays with A', async () => {
    await releaseKey('gemini', LEASED_KEY, HOLDER_B);
    const lease = await getKeyLease('gemini', LEASED_KEY);
    assert.ok(lease, 'expected the lease to survive a non-holder release');
    assert.equal(lease.holder, HOLDER_A);
  });

  // 3. listRouterKeys excludes the leased key.
  await check('listRouterKeys excludes the leased key', async () => {
    const keys = await listRouterKeys('gemini', { unfiltered: true });
    assert.ok(!keys.some((k) => k.key === LEASED_KEY), 'leased key must be excluded');
    assert.ok(keys.some((k) => k.key === SPARE_KEY), 'spare key must stay selectable');
  });

  // 4. assignDistinctKeys never assigns the leased key. EXPECTED FAIL in
  // this tree: it derives from listRouterKeys, which still lists it.
  // Phase 6 (integration note): assignDistinctKeys leases what it
  // assigns, so the spare key it assigns here is released right after
  // the assertions — otherwise it stays leased under the default holder
  // and the later holder-less route calls would read as keyless.
  await check('assignDistinctKeys never assigns the leased key', async () => {
    const assigned = await assignDistinctKeys(2, parallelBuildLeaseHolder(), 'p9c-proof-owner');
    assert.ok(!assigned.some((k) => k.id === leasedId), `leased key id must not be assigned, got [${assigned.map((k) => k.id).join(', ')}]`);
    assert.ok(assigned.some((k) => k.id === spareId), 'spare key must still be assignable');
    for (const k of assigned) {
      await releaseKey(k.provider, k.key, parallelBuildLeaseHolder());
    }
  });

  // 5. A route with the leased key pinned (holder-B's pin) falls through
  // to another key.
  await check('routeChatCompletion pinned to the leased key falls through to another key', async () => {
    const mark = calls.length;
    const result = await routeChatCompletion({
        unfiltered: true,
      model: 'gemini-3.8-flash',
      messages: [{ role: 'user', content: 'build a landing page' }],
      stream: false,
      pinKeyId: leasedId,
    });
    const servedText = await result.response.text();
    const routed = calls.slice(mark).filter((c) => c.model);
    assert.ok(routed.length >= 1, 'expected at least one provider call');
    assert.ok(!routed.some((c) => c.keyLabel === 'leased'),
      `no call may serve on the leased key, got [${routed.map((c) => `${c.model}@${c.keyLabel}`).join(', ')}]`);
    assert.ok(routed.some((c) => c.keyLabel === 'spare'), 'the spare key must serve instead');
    assert.ok(servedText.includes('gemini-3.8-flash'));
  });

  // 6. After holder-A releases, the key is selectable again.
  await check('after holder-A releases, the key is selectable again', async () => {
    await releaseKey('gemini', LEASED_KEY, HOLDER_A);
    assert.equal(await getKeyLease('gemini', LEASED_KEY), null, 'expected no live lease after release');
    const keys = await listRouterKeys('gemini', { unfiltered: true });
    assert.ok(keys.some((k) => k.key === LEASED_KEY), 'leased key must be listed again after release');
    const assigned = await assignDistinctKeys(2, parallelBuildLeaseHolder(), 'p9c-proof-owner');
    assert.ok(assigned.some((k) => k.id === leasedId), 'leased key must be assignable again after release');
    // Same release as check 4: assignDistinctKeys leases what it assigns.
    for (const k of assigned) {
      await releaseKey(k.provider, k.key, parallelBuildLeaseHolder());
    }
  });

  // 7. After release, a pinned route serves on the key again.
  await check('after release, a pinned route serves on the key again', async () => {
    const mark = calls.length;
    const result = await routeChatCompletion({
        unfiltered: true,
      model: 'gemini-3.8-flash',
      messages: [{ role: 'user', content: 'build a landing page' }],
      stream: false,
      pinKeyId: leasedId,
    });
    const servedText = await result.response.text();
    const routed = calls.slice(mark).filter((c) => c.model);
    assert.ok(routed.some((c) => c.keyLabel === 'leased'),
      `expected the released key to serve when pinned, got [${routed.map((c) => `${c.model}@${c.keyLabel}`).join(', ')}]`);
    assert.ok(servedText.includes('gemini-3.8-flash'));
  });
} finally {
  await restoreAll();
}

globalThis.fetch = realFetch;
console.log(`\nFAILOVER P9c PROOF: ${String(passed)} checks passed, ${String(failures.length)} failed.`);
if (failures.length) {
  console.log('Failures (on the integrated branch these must all pass):');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('All lease-exclusivity checks passed.');
