// Failover key-pin proof — the leased/assigned key is the key actually used.
// Run: npx tsx scripts/failover-keypin-proof.mts
// Fake keys only, no network, no real keys. Runs in a throwaway tmp dir
// (like scripts/failover-p6c-proof.mts), so no state backup is needed.
// Proves:
//  (a) a fingerprint pin is served first even when natural order would
//      serve another key;
//  (b) an ID pin using the ORCHESTRATOR's id scheme (`env-gemini-2`)
//      falls through — the router calls the same value `gemini-env-2`.
//      This is the gap the fingerprint pin closes: pool ids are
//      positional and differ across pools, so an id pin can never match
//      across them;
//  (c) a fingerprint pin leased to this request's holder is served, and
//      leased to another holder it falls through (no call on it);
//  (d) the HTTP mount forwards pinKeyFingerprint (and leaseHolder) from
//      the POST body to routeChatCompletion — an HTTP caller can pin;
//  (e) end to end, through the REAL defaultCoderFn (chatOnce): each
//      parallel coder's first provider call uses its assigned leased key.
import assert from 'node:assert';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';

// --- Fake keys (obviously not real) ---------------------------------------
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYPINA,AIzaFAKEKEYPINB';
process.env.GROQ_API_KEYS = '';
delete process.env.GROQ_API_KEY;
process.env.OPENROUTER_API_KEYS = '';
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

// --- Temp workspace (key-state + usage land here, never in the repo) ------
const tmp = await mkdtemp(path.join(tmpdir(), 'keypin-proof-'));
process.chdir(tmp);

// --- Global fetch stub ----------------------------------------------------
// Provider chat calls succeed and are recorded by Bearer key; catalog
// discovery answers from a fixed list; localhost calls (the HTTP-mount
// check's own requests) pass through to the real fetch.
const KEY_A = 'AIzaFAKEKEYPINA';
const KEY_B = 'AIzaFAKEKEYPINB';
const calls: Array<{ url: string; model?: string; key?: string }> = [];
const realFetch = globalThis.fetch;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) {
    return realFetch(input, init);
  }
  const bodyText = typeof init?.body === 'string' ? init.body : null;
  const body: unknown = bodyText ? JSON.parse(bodyText) : null;
  const headers = init?.headers;
  const auth = isRecord(headers) && typeof headers.Authorization === 'string'
    ? headers.Authorization
    : '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  calls.push({ url, model: isRecord(body) && typeof body.model === 'string' ? body.model : undefined, key });
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?')) {
    return Promise.resolve(new Response(JSON.stringify({ models: [
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url === 'https://openrouter.ai/api/v1/models') {
    return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url.includes('generativelanguage.googleapis.com/v1beta/openai/chat/completions')) {
    // Each coder's output must parse into its assigned files, so the
    // content carries FILE blocks for every file the plan mentions.
    const content = [
      '--- FILE: projects/index.html ---\n<!DOCTYPE html><html><head><title>T</title></head><body>X</body></html>\n--- END FILE ---',
      '--- FILE: projects/shop.html ---\n<!DOCTYPE html><html><head><title>S</title></head><body>Y</body></html>\n--- END FILE ---',
      '--- FILE: projects/styles.css ---\n/* css */\n--- END FILE ---',
      '--- FILE: projects/app.js ---\n// js\n--- END FILE ---',
    ].join('\n');
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error('Unexpected fetch: ' + url));
};

const { routeChatCompletion, mountRouter } = await import('../server/router/index.ts');
const { listRouterKeys, getRouterApiKey } = await import('../server/router/keys.ts');
const { leaseKey, releaseKey, keyFingerprint } = await import('../server/agent/keyState.ts');
const { refreshCatalog } = await import('../server/agent/modelChain.ts');
const {
  splitPlanIntoParts, assignDistinctKeys, runParallelCoders, parallelBuildLeaseHolder,
} = await import('../server/agent/parallelBuild.ts');
const express = (await import('express')).default;

await refreshCatalog();

let passed = 0;
const ok = (name: string, fn: () => void | Promise<void>): Promise<void> | void => {
  const r = fn();
  if (r instanceof Promise) return r.then(() => { passed++; console.log(`  PASS ${name}`); });
  passed++;
  console.log(`  PASS ${name}`);
};

const fpB = keyFingerprint(KEY_B);
const allGemini = await listRouterKeys('gemini', { unfiltered: true });
const keyA = allGemini.find((k) => k.key === KEY_A);
const keyB = allGemini.find((k) => k.key === KEY_B);
assert.ok(keyA, 'expected fake key A in the router pool');
assert.ok(keyB, 'expected fake key B in the router pool');
// The id gap, stated plainly: the router's id for key B is a stable
// hash id (gemini-env-<12 hex>, B02); the orchestrator's id for the
// SAME value is env-gemini-2.
assert.match(keyB.id, /^gemini-env-[0-9a-f]{12}$/, `router id for key B must be gemini-env-<hash>, got ${keyB.id}`);

try {
  // (a) Fingerprint pin beats natural order (A is first by insertion).
  calls.length = 0;
  const routedFp = await routeChatCompletion({
      unfiltered: true,
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', content: 'fingerprint pin check' }],
    stream: false,
    pinKeyFingerprint: fpB,
  });
  await routedFp.response.text();
  await ok('fingerprint pin is served first (natural order would serve A)', () => {
    const chatCalls = calls.filter((c) => c.url.includes('/chat/completions'));
    assert.ok(chatCalls.length > 0, 'expected provider calls');
    assert.equal(chatCalls[0].key, KEY_B, `first call must use pinned key B, got ${String(chatCalls[0].key)}`);
  });

  // (b) The orchestrator's id for the same value falls through.
  calls.length = 0;
  const routedId = await routeChatCompletion({
      unfiltered: true,
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', content: 'orchestrator id pin check' }],
    stream: false,
    pinKeyId: 'env-gemini-2',
  });
  await routedId.response.text();
  await ok("orchestrator id pin ('env-gemini-2') falls through to the natural first key", () => {
    const chatCalls = calls.filter((c) => c.url.includes('/chat/completions'));
    assert.ok(chatCalls.length > 0, 'expected provider calls');
    assert.equal(chatCalls[0].key, KEY_A, `id pin must fall through to key A, got ${String(chatCalls[0].key)}`);
  });

  // (c) Fingerprint pin + lease holder: own holder served, foreign falls through.
  assert.equal(await leaseKey('gemini', KEY_B, 'holder-x'), true);
  calls.length = 0;
  const routedOwn = await routeChatCompletion({
      unfiltered: true,
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', content: 'pinned lease own-holder check' }],
    stream: false,
    pinKeyFingerprint: fpB,
    leaseHolder: 'holder-x',
  });
  await routedOwn.response.text();
  await ok('fingerprint pin leased to this holder is served first', () => {
    const chatCalls = calls.filter((c) => c.url.includes('/chat/completions'));
    assert.equal(chatCalls[0]?.key, KEY_B, `first call must use pinned key B, got ${String(chatCalls[0]?.key)}`);
  });
  calls.length = 0;
  const routedForeign = await routeChatCompletion({
      unfiltered: true,
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', content: 'pinned lease foreign-holder check' }],
    stream: false,
    pinKeyFingerprint: fpB,
    leaseHolder: 'holder-y',
  });
  await routedForeign.response.text();
  await ok('fingerprint pin leased to another holder never serves', () => {
    const chatCalls = calls.filter((c) => c.url.includes('/chat/completions'));
    assert.ok(chatCalls.length > 0, 'expected provider calls');
    assert.ok(!chatCalls.some((c) => c.key === KEY_B), 'leased key B must never be called');
    assert.equal(chatCalls[0].key, KEY_A, `first call must fall through to key A, got ${String(chatCalls[0].key)}`);
  });
  await releaseKey('gemini', KEY_B, 'holder-x');

  // (d) HTTP mount forwards the pin from the POST body.
  // C03-C1: the mount is identity-scoped — register the owner pairing
  // and thread it in the body (identity-less loopback fails closed).
  const { registerPairing: registerKeypinOwner } = await import('../server/agent/pairingRegistry.ts');
  registerKeypinOwner('keypin-proof-owner');
  const app = express();
  app.use(express.json());
  mountRouter(app);
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => { resolve(s); });
  });
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object', 'expected bound address');
    const port = addr.port;
    calls.length = 0;
    const httpRes = await realFetch(`http://127.0.0.1:${String(port)}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${getRouterApiKey()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-3.8-flash',
        messages: [{ role: 'user', content: 'http pin check' }],
        stream: false,
        pinKeyFingerprint: fpB,
        ownerKey: 'keypin-proof-owner', // C03-C1 identity-scoped mount
      }),
    });
    assert.equal(httpRes.status, 200, `HTTP mount must answer 200, got ${String(httpRes.status)}`);
    await httpRes.text();
    await ok('HTTP mount forwards pinKeyFingerprint to the router', () => {
      const chatCalls = calls.filter((c) => c.url.includes('/chat/completions'));
      assert.ok(chatCalls.length > 0, 'expected provider calls behind the HTTP mount');
      assert.equal(chatCalls[0].key, KEY_B, `first call behind HTTP must use pinned key B, got ${String(chatCalls[0].key)}`);
      assert.equal(httpRes.headers.get('x-served-key'), 'gemini key 2 (env)');
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  }

  // (e) End to end: assigned leased keys are the keys the coders' calls use.
  const PLAN_2_PARTS = [
    'ARCHITECTURE: A two-page shop. Shared design: indigo theme, system font.',
    'FILE OPERATIONS: create projects/index.html, projects/shop.html, projects/styles.css, projects/app.js.',
    'PARTS:',
    '1. Structure — files: projects/index.html, projects/shop.html',
    '2. Styling — files: projects/styles.css, projects/app.js',
  ].join('\n');
  const holder = parallelBuildLeaseHolder('keypin-proof');
  // Env keys are owner-pool only: assign as the registered owner
  // pairing, exactly as the production caller scopes by execCtx.
  const { registerPairing } = await import('../server/agent/pairingRegistry.ts');
  registerPairing('keypin-proof-owner');
  const keys = await assignDistinctKeys(2, holder, 'keypin-proof-owner');
  assert.equal(keys.length, 2, `expected 2 assigned keys, got ${String(keys.length)}`);
  const assignedFps = new Set(keys.map((k) => keyFingerprint(k.key)));
  calls.length = 0;
  const result = await runParallelCoders({
    task: 'Build a two-page shop',
    architecture: 'Shared design: indigo theme.',
    parts: splitPlanIntoParts(PLAN_2_PARTS) ?? [],
    keys,
    sessionId: 'keypin-proof',
    execCtx: { sessionId: 'keypin-proof', pairingId: 'keypin-proof-owner', onAgentStep: () => {} },
    leaseHolder: holder,
  });
  await ok('each coder call uses its assigned leased key (real defaultCoderFn)', () => {
    assert.equal(result.ran, true, 'parallel run must have run');
    // C1 (audit20): session 'keypin-proof' — writtenFiles are session targets.
    assert.deepEqual(result.writtenFiles.sort(), ['projects/keypin-proof/app.js', 'projects/keypin-proof/index.html', 'projects/keypin-proof/shop.html', 'projects/keypin-proof/styles.css']);
    const chatCalls = calls.filter((c) => c.url.includes('/chat/completions'));
    assert.equal(chatCalls.length, 2, `expected exactly 2 coder provider calls, got ${String(chatCalls.length)}`);
    const usedFps = new Set(chatCalls.map((c) => keyFingerprint(c.key || '')));
    assert.deepEqual([...usedFps].sort(), [...assignedFps].sort(), 'the keys that served must be exactly the assigned leased keys');
  });
  // Leases released by the run's finally.
  for (const k of keys) {
    const { getKeyLease } = await import('../server/agent/keyState.ts');
    assert.equal(await getKeyLease(k.provider, k.key), null, `key ${k.id} must be released after the run`);
  }
} catch (err) {
  console.error('\nFAILOVER KEYPIN PROOF: FAILED:', err);
  process.exitCode = 1;
} finally {
  globalThis.fetch = realFetch;
}

if (!process.exitCode) {
  console.log(`\nFAILOVER KEYPIN PROOF: ${String(passed)} checks passed, 0 failed.`);
}
