// Round 4 memory slice — regression tests for M1 (malformed persisted
// usage rows) and L2 (env-token disconnect warning during a GitHub outage).
//
// Run: npx tsx server/agent/__tests__/test-r4-memory-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Temp cwd, stubbed fetch, in-memory fake Firestore — no live GitHub,
// no live Firestore, no real data/ touched.
//
// M1 negative control: on the old code the summary call below throws
// `TypeError: Cannot read properties of undefined (reading 'requests')`
// for the empty-`byAgent` row, and the string-numeric rows corrupt the
// totals (`totalRequests` becomes the string "03").
// L2 negative control: on the old code the disconnect below (GitHub
// /user rejecting) returns a bare `{ success: true }` with no message
// even though GITHUB_TOKEN stays live.

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TEST_SERVER_TOKEN = 'test-server-token-for-r4-memory-fixes';
const TEST_TOKEN_PAT = 'ghp_test-token-r4-pat';
const TEST_ENV_TOKEN = 'ghp_FAKEENVTOKEN';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r4-memory-fixes-'));
process.chdir(tmp);
fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });

// Env is read at call time by githubAuth, but set it before the import
// anyway (same pattern as test-github-token-persist.ts).
process.env.SERVER_AUTH_TOKEN = TEST_SERVER_TOKEN;
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.GITHUB_TOKEN = '';

// ---------------------------------------------------------------------------
// fetch stub: GET https://api.github.com/user succeeds unless
// `userShouldFail` is set (the simulated GitHub outage for L2).
// ---------------------------------------------------------------------------
const realFetch = globalThis.fetch;
let userShouldFail = false;
globalThis.fetch = (input: unknown): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === 'https://api.github.com/user') {
    if (userShouldFail) return Promise.reject(new Error('simulated GitHub outage'));
    return Promise.resolve(
      new Response(
        JSON.stringify({ login: 'test-user', avatar_url: 'https://example.invalid/avatar.png' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
  }
  return Promise.reject(new Error(`Unexpected fetch in test: ${url}`));
};

// ---------------------------------------------------------------------------
// In-memory fake Firestore (only the chain githubAuth uses).
// ---------------------------------------------------------------------------
class FakeRef {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly path: string,
  ) {}

  collection(name: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${name}`);
  }

  doc(id: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${id}`);
  }

  get(): Promise<{ exists: boolean; data: () => unknown }> {
    const data = this.store.get(this.path);
    return Promise.resolve({ exists: data !== undefined, data: () => data });
  }

  set(data: Record<string, unknown>): Promise<void> {
    this.store.set(this.path, { ...data });
    return Promise.resolve();
  }

  delete(): Promise<void> {
    this.store.delete(this.path);
    return Promise.resolve();
  }
}

class FakeFirestore {
  readonly store = new Map<string, unknown>();

  collection(name: string): FakeRef {
    return new FakeRef(this.store, name);
  }
}

const usage = await import('../usage.ts');
const {
  disconnectGitHubToken,
  getGitHubToken,
  readStoredGitHubToken,
  setCloudHandleForTests,
  storeLegacyGitHubTokenForTests,
} = await import('../githubAuth.ts');
// C1b: legacy-slot resolution is owner-pairing-only; the disconnect
// check runs as a recorded owner pairing (registry in the temp cwd).
const OWNER_PAIRING = 'dd'.repeat(16);
const { registerPairing, setPairingRegistryFileForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');
setPairingRegistryFileForTests(path.join(process.cwd(), 'data', 'pairings.json'));
setPairingRegistryMirrorForTests(null);
registerPairing(OWNER_PAIRING);
import type { Firestore } from 'firebase-admin/firestore';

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

function setEnv(name: string, value: string | undefined): void {
  process.env[name] = value === undefined ? '' : value;
}

// M1 rows, written BEFORE the first summary call (the loader caches):
//  A — empty byAgent / byAgentPc (the audit's first probe: threw).
//  B — partial byAgent / byAgentPc with string numerics.
//  C — no aggregates at all, with string numerics in the steps
//      (exercises the step-fallback loops, not just the aggregates).
const rows = [
  {
    sessionId: 'session-r4-a',
    owner: 'legacy',
    startedAt: 1,
    endedAt: 2,
    requests: 3,
    promptTokens: 110,
    completionTokens: 55,
    totalTokens: 165,
    cachedTokens: 0,
    estimated: false,
    toolCalls: 0,
    directServed: false,
    byAgent: {},
    byAgentPc: {},
    steps: [
      { agent: 'coder', kind: 'llm', model: 'm', provider: 'gemini', tier: 1, requests: 1, promptTokens: 10, completionTokens: 5, estimated: false },
    ],
  },
  {
    sessionId: 'session-r4-b',
    owner: 'legacy',
    startedAt: 3,
    endedAt: 4,
    requests: '3',
    promptTokens: 30,
    completionTokens: 20,
    totalTokens: 50,
    cachedTokens: 0,
    estimated: false,
    toolCalls: 0,
    directServed: false,
    byAgent: { main: { requests: 2, tokens: 20 } },
    byAgentPc: { main: { promptTokens: '10', completionTokens: 5 } },
    steps: [
      { agent: 'main', kind: 'llm', model: 'm', provider: 'gemini', tier: 1, requests: 1, promptTokens: 30, completionTokens: 20, estimated: false },
    ],
  },
  {
    sessionId: 'session-r4-c',
    owner: 'legacy',
    startedAt: 5,
    endedAt: 6,
    requests: '2',
    promptTokens: 15,
    completionTokens: 5,
    totalTokens: 20,
    cachedTokens: 0,
    estimated: false,
    toolCalls: 0,
    directServed: false,
    steps: [
      { agent: 'coder', kind: 'llm', model: 'm', provider: 'gemini', tier: 1, requests: '2', promptTokens: '10', completionTokens: '5', estimated: false },
    ],
  },
];
fs.writeFileSync(path.join(tmp, 'data', 'agent-usage.json'), JSON.stringify(rows), 'utf-8');

try {
  await check('R4 M1: malformed persisted rows never crash the summary and totals stay numeric', async () => {
    const summary = await usage.agentUsageSummary();
    assert.strictEqual(summary.turnCount, 3, `all three crafted turns must load, got ${String(summary.turnCount)}`);
    assert.strictEqual(typeof summary.totalRequests, 'number', `totalRequests must stay a number, got ${typeof summary.totalRequests}`);
    assert.strictEqual(summary.totalRequests, 8, `total requests must be 3 + 3 + 2, got ${String(summary.totalRequests)}`);
    assert.strictEqual(summary.totalTokens, 235, `total tokens must be 165 + 50 + 20, got ${String(summary.totalTokens)}`);
    // Row A: empty aggregates repair to all-zero (no step fallback).
    // Row B: partial aggregates repair — only main survives, others 0.
    assert.strictEqual(summary.byAgent.main.requests, 2, `main requests must be 2 (row B), got ${String(summary.byAgent.main.requests)}`);
    assert.strictEqual(summary.byAgent.main.tokens, 20, `main tokens must be 20 (row B), got ${String(summary.byAgent.main.tokens)}`);
    assert.strictEqual(summary.byAgentPc.main.promptTokens, 10, `main prompt tokens must be 10 (row B, string coerced), got ${String(summary.byAgentPc.main.promptTokens)}`);
    assert.strictEqual(summary.byAgentPc.main.completionTokens, 5, `main completion tokens must be 5 (row B), got ${String(summary.byAgentPc.main.completionTokens)}`);
    // Row C: no aggregates, so the step fallback sums the (string)
    // step numerics after coercion.
    assert.strictEqual(summary.byAgent.coder.requests, 2, `coder requests must be 2 (row C), got ${String(summary.byAgent.coder.requests)}`);
    assert.strictEqual(summary.byAgent.coder.tokens, 15, `coder tokens must be 15 (row C), got ${String(summary.byAgent.coder.tokens)}`);
    assert.strictEqual(summary.byAgentPc.coder.promptTokens, 10, `coder prompt tokens must be 10 (row C), got ${String(summary.byAgentPc.coder.promptTokens)}`);
    assert.strictEqual(summary.byAgentPc.coder.completionTokens, 5, `coder completion tokens must be 5 (row C), got ${String(summary.byAgentPc.coder.completionTokens)}`);
    // The loaded rows the summary returns carry the repaired shape.
    const rowB = summary.turns.find((t) => t.sessionId === 'session-r4-b');
    assert.ok(rowB, 'row B must be returned');
    assert.strictEqual(rowB.byAgent?.planner.requests, 0, 'repaired row B must zero-fill the missing planner bucket');
    assert.strictEqual(rowB.byAgentPc?.main.promptTokens, 10, 'repaired row B must coerce the string promptTokens to 10');
  });

  await check('R4 M1: byAgentPromptCompletion tolerates a partial byAgentPc', () => {
    const totals = usage.usageTotals(usage.newTurnUsage('session-r4-live'));
    const partial = {
      ...totals,
      byAgentPc: { main: { promptTokens: 7, completionTokens: 3 } } as unknown as typeof totals.byAgentPc,
    };
    const split = usage.byAgentPromptCompletion(partial);
    assert.strictEqual(split.main.promptTokens, 7, `main prompt tokens must be 7, got ${String(split.main.promptTokens)}`);
    assert.strictEqual(split.planner.promptTokens, 0, `missing planner bucket must read as 0, got ${String(split.planner.promptTokens)}`);
    assert.strictEqual(split.planner.completionTokens, 0, 'missing planner completion must read as 0');
  });

  await check('R4 L2: PAT disconnect during a GitHub outage still warns GITHUB_TOKEN stays live', async () => {
    const fake = new FakeFirestore();
    setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
    try {
      setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
      setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '');
      setEnv('GITHUB_TOKEN', TEST_ENV_TOKEN);
      // Store the PAT while GitHub is reachable (store needs /user
      // for the login), then take GitHub down for the disconnect.
      userShouldFail = false;
      await storeLegacyGitHubTokenForTests(TEST_TOKEN_PAT, 'pat');
      assert.ok(await readStoredGitHubToken(), 'precondition: PAT must be stored');
      userShouldFail = true;
      const result = await disconnectGitHubToken(OWNER_PAIRING);
      assert.strictEqual(result.success, true);
      assert.ok(
        typeof result.message === 'string' && result.message.includes('GITHUB_TOKEN'),
        `disconnect during an outage must still warn about GITHUB_TOKEN, got ${String(result.message)}`,
      );
      assert.ok(
        typeof result.message === 'string' && result.message.includes('still valid at GitHub'),
        `PAT disconnect must still carry the PAT warning, got ${result.message}`,
      );
      assert.strictEqual(await readStoredGitHubToken(), null, 'PAT must be deleted locally');
      // And the warning is honest: once GitHub recovers, the env
      // token is live again.
      userShouldFail = false;
      const live = await getGitHubToken(OWNER_PAIRING);
      assert.ok(live, 'env token must still be live after the disconnect');
      assert.strictEqual(live.source, 'env');
    } finally {
      userShouldFail = false;
      setCloudHandleForTests(null);
    }
  });
} finally {
  globalThis.fetch = realFetch;
}

console.log(`\nr4-memory-fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  FAILED: ${f}`);
  process.exitCode = 1;
}
fs.rmSync(tmp, { recursive: true, force: true });
