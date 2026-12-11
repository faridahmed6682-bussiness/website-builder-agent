// buildTokenBreakdown S14 regressions (2026-12-09) —
// server/agent/buildTokenBreakdown.ts had two untrusted-input bugs that
// usage.ts had already fixed in its own functions (R3 L2 / R4 M1):
//   F3: the steps fallback used the prototype-chain `in` test, so a step
//       with agent '__proto__' wrote .requests/.tokens onto
//       Object.prototype, and string numerics concatenated instead of
//       adding.
//   F4: the byAgentPc branch dereferenced totals.byAgent[a] with no
//       guard, throwing TypeError on a totals object with byAgentPc
//       present but byAgent missing/partial.
//
// Run: npx tsx server/agent/__tests__/test-build-token-breakdown.ts
// Exit 0 on pass, non-zero on failure.

import assert from 'node:assert';

const { buildTokenBreakdown } = await import('../buildTokenBreakdown.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Hand-built totals (as if loaded from disk JSON): every field a real
// UsageTotals carries, with the aggregates under test overridden.
function baseTotals(overrides: Record<string, unknown> = {}): unknown {
  return {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: undefined,
    estimated: false,
    toolCalls: 0,
    toolCacheHits: 0,
    directServed: false,
    byTier: {},
    byAgent: undefined,
    byAgentPc: undefined,
    byAgentCached: undefined,
    steps: [],
    ...overrides,
  };
}

await check('F3: __proto__/toString step agents fall back to main without polluting Object.prototype', () => {
  const totals = baseTotals({
    requests: 3,
    promptTokens: 105,
    completionTokens: 50,
    totalTokens: 155,
    steps: [
      { kind: 'llm', agent: '__proto__', tier: 1, requests: 2, promptTokens: '100', completionTokens: 50, cachedTokens: 10, estimated: false },
      { kind: 'llm', agent: 'toString', tier: 1, requests: 1, promptTokens: 5, completionTokens: 0, estimated: false },
    ],
  });
  const b = buildTokenBreakdown(totals as never);
  // Unknown agents land on 'main', with string numerics coerced (not concatenated).
  assert.strictEqual(b.byAgent.main.requests, 3, 'main must collect both unknown-agent steps');
  assert.strictEqual(b.byAgent.main.promptTokens, 105, 'string "100" + 5 must add to 105, not concatenate');
  assert.strictEqual(b.byAgent.main.completionTokens, 50);
  assert.strictEqual(b.byAgent.main.cachedTokens, 10);
  assert.strictEqual(b.totals.cachedTokens, 10, 're-sum stands when totals.cachedTokens is absent');
  // The old `in` test wrote onto Object.prototype — prove it did not happen.
  assert.strictEqual(Object.prototype.hasOwnProperty('requests'), false, 'Object.prototype must not gain .requests');
  assert.strictEqual(Object.prototype.hasOwnProperty('promptTokens'), false, 'Object.prototype must not gain .promptTokens');
  assert.strictEqual(({} as Record<string, unknown>).requests, undefined, 'a fresh object must not see .requests');
  assert.strictEqual(typeof ({}).toString, 'function', 'inherited toString must stay a function');
});

await check('F4: byAgentPc present but byAgent missing does not throw; partial buckets read as 0', () => {
  const totals = baseTotals({
    requests: 1,
    promptTokens: 100,
    completionTokens: 20,
    totalTokens: 120,
    cachedTokens: 30,
    byAgentPc: { planner: { promptTokens: '100', completionTokens: 20 } },
    byAgentCached: { planner: 30 },
    // byAgent deliberately absent (hand-built / disk row).
  });
  const b = buildTokenBreakdown(totals as never);
  assert.strictEqual(b.byAgent.planner.promptTokens, 100, 'string "100" must coerce to 100');
  assert.strictEqual(b.byAgent.planner.completionTokens, 20);
  assert.strictEqual(b.byAgent.planner.cachedTokens, 30);
  assert.strictEqual(b.byAgent.planner.requests, 0, 'missing byAgent bucket reads as 0, not a throw');
  assert.strictEqual(b.byAgent.coder.requests, 0);
  assert.strictEqual(b.byAgent.coder.promptTokens, 0);
  assert.strictEqual(b.byAgent.coder.cachedTokens, 0);
});

await check('F4: byAgent present but partial (one agent only) does not throw', () => {
  const totals = baseTotals({
    requests: 3,
    promptTokens: 10,
    completionTokens: 0,
    totalTokens: 10,
    cachedTokens: 0,
    byAgentPc: { planner: { promptTokens: 10, completionTokens: 0 } },
    byAgentCached: {},
    byAgent: { planner: { requests: 3, tokens: 10 } },
  });
  const b = buildTokenBreakdown(totals as never);
  assert.strictEqual(b.byAgent.planner.requests, 3);
  assert.strictEqual(b.byAgent.planner.promptTokens, 10);
  assert.strictEqual(b.byAgent.coder.requests, 0, 'absent coder bucket reads as 0');
  assert.strictEqual(b.byAgent.vision.promptTokens, 0);
});

await check('R2-P1-S14-L1: steps missing entirely does not throw; all agent rows stay zero', () => {
  const totals = baseTotals({
    requests: 2,
    promptTokens: 10,
    completionTokens: 4,
    totalTokens: 14,
    steps: undefined,
  });
  const b = buildTokenBreakdown(totals as never);
  assert.strictEqual(b.byAgent.main.requests, 0);
  assert.strictEqual(b.byAgent.coder.promptTokens, 0);
  assert.strictEqual(b.totals.requests, 2);
});

await check('R2-P1-S14-L1: null / non-object steps are skipped; valid steps still sum', () => {
  const totals = baseTotals({
    requests: 1,
    promptTokens: 7,
    completionTokens: 3,
    totalTokens: 10,
    steps: [
      null,
      'junk-step',
      { kind: 'llm', agent: 'coder', tier: 1, requests: 1, promptTokens: 7, completionTokens: 3, cachedTokens: 0, estimated: false },
    ],
  });
  const b = buildTokenBreakdown(totals as never);
  assert.strictEqual(b.byAgent.coder.requests, 1, 'valid step must still be counted');
  assert.strictEqual(b.byAgent.coder.promptTokens, 7);
  assert.strictEqual(b.byAgent.coder.completionTokens, 3);
  assert.strictEqual(b.byAgent.main.requests, 0, 'null/string steps must not land on main');
});

await check('R2-P1-S14-L2: totals block coerces string numerics to numbers', () => {
  const totals = baseTotals({
    requests: '3',
    promptTokens: '1200',
    completionTokens: '50',
    totalTokens: '1250',
    cachedTokens: 30,
    steps: [],
  });
  const b = buildTokenBreakdown(totals as never);
  assert.strictEqual(b.totals.requests, 3);
  assert.strictEqual(typeof b.totals.requests, 'number', 'requests must be a number, not "3"');
  assert.strictEqual(b.totals.promptTokens, 1200);
  assert.strictEqual(typeof b.totals.promptTokens, 'number');
  assert.strictEqual(b.totals.completionTokens, 50);
  assert.strictEqual(b.totals.totalTokens, 1250);
  assert.strictEqual(typeof b.totals.totalTokens, 'number');
  assert.strictEqual(b.totals.cachedTokens, 30);
});

await check('R2-P2-S14-L6: cachedTokens override is coerced (NaN/Infinity/negative never reach the summary)', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -50]) {
    const b = buildTokenBreakdown(baseTotals({ cachedTokens: bad, steps: [] }) as never);
    assert.strictEqual(b.totals.cachedTokens, 0, `cachedTokens ${String(bad)} must coerce to 0`);
  }
  const good = buildTokenBreakdown(baseTotals({ cachedTokens: 42, steps: [] }) as never);
  assert.strictEqual(good.totals.cachedTokens, 42, 'a valid cached sum still wins');
});

await check('R2-P2-S14-L6: partial aggregate (only one of byAgentPc/byAgentCached) falls back to steps', () => {
  const b = buildTokenBreakdown(baseTotals({
    byAgentPc: { coder: { promptTokens: 999, completionTokens: 999 } },
    // byAgentCached absent — partial disk row.
    steps: [
      { kind: 'llm', agent: 'coder', tier: 1, requests: 1, promptTokens: 10, completionTokens: 5, cachedTokens: 3, estimated: false },
    ],
  }) as never);
  assert.strictEqual(b.byAgent.coder.promptTokens, 10, 'steps must win over a partial aggregate');
  assert.strictEqual(b.byAgent.coder.cachedTokens, 3);
});

await check('R2-P2-S14-L6: non-array steps does not throw', () => {
  const b = buildTokenBreakdown(baseTotals({ steps: { coder: 1 } }) as never);
  assert.strictEqual(b.byAgent.coder.requests, 0);
  assert.strictEqual(b.totals.cachedTokens, 0);
});

if (failures.length > 0) {
  console.error(`build-token-breakdown-s14: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`build-token-breakdown-s14: all ${String(checks)} checks passed`);
