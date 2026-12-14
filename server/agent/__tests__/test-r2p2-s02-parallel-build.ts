/**
 * R2 Pass 2 slice S02 (parallel build) — regression tests for all 15
 * findings: H1 Antigravity abort/total-timeout, M1 memory-cap-0 defer,
 * M2 global coder-slot reservation, M3 memory cap must not re-deal
 * parts, M4 wave merge-throw isolation, M5 retry-merge cancellation
 * re-check, M6 lease refresh, L1 once-per-turn claim, L2 closing
 * status, L3 excess/spare lease release, L4 queued parts not running,
 * L5 retry accounting, L6 alias-path dedupe, L7 directory paths,
 * L8 launch-event throw lease release.
 *
 * Repo style: standalone tsx script, node:assert, temp cwd per scenario.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.NODE_ENV = 'test';
// Fake env keys for the tryRunParallelBuild scenarios (never real keys).
const ENV_KEYS = ['fake-gemini-key-a', 'fake-gemini-key-b', 'fake-gemini-key-c', 'fake-gemini-key-d'];
process.env.GEMINI_API_KEYS = ENV_KEYS.join(',');
delete process.env.GEMINI_API_KEY;
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

// R2-P3-S29-M1: chdir to a tmp dir BEFORE importing anything that
// (transitively) loads keyState.ts — it pins data/key-state.json from
// process.cwd() at import time, so importing from the repo root made
// every run lease/release through the real store. Per-scenario
// freshCwd() calls below only move the projects/ writes; the key-state
// file stays in this isolated dir for the whole run.
const ISOLATED_CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p2-s02-home-'));
process.chdir(ISOLATED_CWD);

const pb = await import('../parallelBuild.ts');
const { runParallelCoders, tryRunParallelBuild, sessionFileTarget, normalizeCoderPath, splitPlanIntoParts, parallelBuildLeaseHolder } = pb;
const { antigravityCoderFn } = await import('../antigravityCoder.ts');
const { startAntigravityTask } = await import('../antigravity.ts');
const { leaseKey, getKeyLease } = await import('../keyState.ts');
const { registerPairing } = await import('../pairingRegistry.ts');
registerPairing('s02-owner');

let checks = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  checks++;
  console.log(`ok - ${name}`);
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
function freshCwd(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p2-s02-'));
  process.chdir(dir);
  return dir;
}
type FakeKey = { id: string; provider: 'gemini' | 'groq' | 'openrouter'; name: string; key: string; source: 'env'; cooldownUntil: number; uses: number };
const fakeKey = (id: string, provider: FakeKey['provider'] = 'gemini'): FakeKey =>
  ({ id, provider, name: id, key: `fake-${id}`, source: 'env', cooldownUntil: 0, uses: 0 });
const strictFor = (files: string[], body = '<h1>x</h1>'): string =>
  files.map((f) => `--- FILE: ${f} ---\n${body}\n--- END FILE ---`).join('\n');
const partIndexOf = (user: string): number => {
  const m = /YOUR PART \((\d+) of/.exec(user);
  return m ? Number.parseInt(m[1], 10) - 1 : 0;
};
let sessionSeq = 0;
const nextSession = (tag: string): string => `s02-${tag}-${String(++sessionSeq)}`;

// ------------------------------------------------- M1 (R2-P3-S29) ---
await check('isolation: key-state writes land in the tmp cwd, never the repo data/ store', async () => {
  assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
  await leaseKey('gemini', 'fake-isolation-probe-key', 's02-isolation-probe');
  assert.ok(
    fs.existsSync(path.join(ISOLATED_CWD, 'data', 'key-state.json')),
    'keyState must write data/key-state.json under the tmp cwd it was imported from',
  );
});

// ---------------------------------------------------------------- H1 ---
await check('H1: Antigravity coder honours a pre-aborted signal (no key attempt)', async () => {
  freshCwd();
  let starts = 0;
  const fn = antigravityCoderFn({
    listGeminiKeys: async () => [fakeKey('ag1') as never, fakeKey('ag2') as never],
    leaseKeyFn: async () => true,
    releaseKeyFn: async () => undefined,
    recordFailureFn: async () => undefined,
    startTask: (async () => { starts++; throw new Error('must not run'); }) as never,
  });
  const ac = new AbortController();
  ac.abort(new DOMException('Cancelled by user', 'AbortError'));
  await assert.rejects(
    fn({ system: 's', user: 'u', chain: [], maxTokens: 100, timeoutMs: 90000, signal: ac.signal }),
    /cancel|abort/i,
  );
  assert.strictEqual(starts, 0, 'an aborted run must not start any Antigravity task');
});

await check('H1: Antigravity key loop is bounded by ONE total deadline and forwards the signal', async () => {
  freshCwd();
  const seen: Array<{ timeoutMs?: number; signal?: AbortSignal }> = [];
  const fn = antigravityCoderFn({
    // Test seam: shrink the 10-minute total floor so the cap is observable.
    totalTimeoutMs: 55,
    listGeminiKeys: async () => [fakeKey('ag1') as never, fakeKey('ag2') as never, fakeKey('ag3') as never],
    leaseKeyFn: async () => true,
    releaseKeyFn: async () => undefined,
    recordFailureFn: async () => undefined,
    startTask: (async (o: { timeoutMs?: number; signal?: AbortSignal }) => {
      seen.push({ timeoutMs: o.timeoutMs, signal: o.signal });
      await sleep(30);
      throw new Error('HTTP 429 quota');
    }) as never,
  } as never);
  const ac = new AbortController();
  const started = Date.now();
  await assert.rejects(
    fn({ system: 's', user: 'u', chain: [], maxTokens: 100, timeoutMs: 90000, signal: ac.signal }),
    /Antigravity coder failed|timed out|deadline/i,
  );
  assert.ok(seen.length >= 1 && seen.length <= 2, `total deadline must stop the key loop, got ${String(seen.length)} attempts`);
  assert.ok(Date.now() - started < 500, 'the loop must not multiply the timeout per key');
  for (const s of seen) {
    assert.ok((s.timeoutMs ?? Infinity) <= 55, `per-attempt timeout must be the REMAINING total, got ${String(s.timeoutMs)}`);
    assert.strictEqual(s.signal, ac.signal, 'the abort signal must reach startAntigravityTask');
  }
});

await check('H1: startAntigravityTask aborts the poll loop and cancels the interaction', async () => {
  freshCwd();
  let cancelled = 0;
  const client = {
    interactions: {
      create: async () => ({ id: 'int-1', status: 'running' }),
      get: async () => ({ id: 'int-1', status: 'running' }),
      cancel: async () => { cancelled++; return { id: 'int-1', status: 'cancelled' }; },
    },
    environments: { delete: async () => ({}) },
  };
  const ac = new AbortController();
  const task = startAntigravityTask({
    apiKey: 'fake-key', prompt: 'build', pollMs: 15, timeoutMs: 60000,
    signal: ac.signal,
    clientFactory: async () => client as never,
  } as never);
  await sleep(50);
  ac.abort(new DOMException('Cancelled by user', 'AbortError'));
  await assert.rejects(task, /cancel|abort/i);
  assert.ok(cancelled >= 1, 'abort must cancel the remote interaction');
});

// ---------------------------------------------------------------- M1 ---
await check('M1: memory cap 0 mid-run defers remaining parts (tryRun-originated run)', async () => {
  freshCwd();
  const sessionId = nextSession('m1');
  const caps = [2, 0];
  let calls = 0;
  const parts = [1, 2, 3, 4].map((i) => ({ title: `P${String(i)}`, files: [`p${String(i)}.html`] }));
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('m1k1'), fakeKey('m1k2'), fakeKey('m1k3'), fakeKey('m1k4')],
    spareKeys: [], sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never,
    deferOnMemoryCapZero: true,
    memoryCapFn: () => caps.shift() ?? 0,
    coderFn: async (o: { user: string; pinKeyId?: string }) => { calls++; return { text: strictFor(parts[partIndexOf(o.user)].files), model: 'm' }; },
  } as never);
  assert.strictEqual(calls, 2, `cap 0 must launch no further coders, got ${String(calls)} calls`);
  assert.strictEqual(result.parts[0].status, 'done');
  assert.strictEqual(result.parts[2].status, 'skipped');
  assert.strictEqual(result.parts[3].status, 'skipped');
  assert.ok(result.failedFiles.includes('p3.html') && result.failedFiles.includes('p4.html'),
    'deferred files must be reported failed so the serial main agent writes them');
  assert.ok(result.skippedFiles.includes('p3.html'), 'deferred files must also be reported skipped');
});

await check('M1: memory cap 0 before the retry wave defers retries', async () => {
  freshCwd();
  const sessionId = nextSession('m1r');
  const caps = [4, 0];
  let calls = 0;
  const parts = [{ title: 'A', files: ['a.html'] }, { title: 'B', files: ['b.html'] }];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('m1rk1'), fakeKey('m1rk2')],
    spareKeys: [fakeKey('m1rs1', 'groq'), fakeKey('m1rs2', 'groq')],
    sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never,
    deferOnMemoryCapZero: true,
    memoryCapFn: () => caps.shift() ?? 0,
    coderFn: async () => { calls++; return { text: 'no files here', model: 'm' }; },
  } as never);
  assert.strictEqual(calls, 2, `deferred retries must not launch, got ${String(calls)} calls`);
  assert.strictEqual(result.parts[0].status, 'failed');
  assert.ok(!result.parts[0].retried, 'a deferred retry never ran');
});

// ---------------------------------------------------------------- M2 ---
await check('M2: concurrent runs share one global coder-slot budget', async () => {
  freshCwd();
  let concurrent = 0;
  let maxConcurrent = 0;
  const makeRun = (tag: string): Promise<unknown> => {
    const sessionId = nextSession(tag);
    const parts = [1, 2, 3, 4].map((i) => ({ title: `${tag}${String(i)}`, files: [`${tag}${String(i)}.html`] }));
    return runParallelCoders({
      task: 't', architecture: 'a', parts,
      keys: [1, 2, 3, 4].map((i) => fakeKey(`${tag}k${String(i)}`)),
      spareKeys: [], sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never,
      coderFn: async (o: { user: string; pinKeyId?: string }) => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        try {
          await sleep(90);
          return { text: strictFor(parts[partIndexOf(o.user)].files), model: 'm' };
        } finally { concurrent--; }
      },
    } as never);
  };
  await Promise.all([makeRun('m2a'), makeRun('m2b')]);
  assert.ok(maxConcurrent <= 4, `two runs must not exceed the global cap of 4, saw ${String(maxConcurrent)}`);
});

// ---------------------------------------------------------------- M3 ---
await check('M3: more parts than keys reuses keys across waves instead of dropping parts', async () => {
  freshCwd();
  const sessionId = nextSession('m3');
  const parts = [1, 2, 3, 4].map((i) => ({ title: `P${String(i)}`, files: [`q${String(i)}.html`] }));
  const pins: Array<string | undefined> = [];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('m3k1'), fakeKey('m3k2')],
    spareKeys: [], sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never,
    memoryCapFn: () => 2,
    coderFn: async (o: { user: string; pinKeyId?: string }) => { pins.push(o.pinKeyId); return { text: strictFor(parts[partIndexOf(o.user)].files), model: 'm' }; },
  } as never);
  assert.strictEqual(result.parts.length, 4, 'all 4 parts must survive a 2-key / cap-2 run');
  assert.ok(result.parts.every((p) => p.status === 'done'), `all parts done, got ${result.parts.map((p) => p.status).join(',')}`);
  assert.deepStrictEqual(pins, ['m3k1', 'm3k2', 'm3k1', 'm3k2'], 'keys are reused per wave, distinct within a wave');
});

await check('M3: tryRunParallelBuild memory cap limits concurrency, not part count', async () => {
  freshCwd();
  const sessionId = nextSession('m3t');
  let concurrent = 0;
  let maxConcurrent = 0;
  const plan = 'ARCHITECTURE: site.\nPARTS:\n1. A — files: a1.html\n2. B — files: b1.html\n3. C — files: c1.html\n4. D — files: d1.html\n';
  const result = await tryRunParallelBuild({
    planText: plan, task: 'build', sessionId,
    execCtx: { sessionId, pairingId: 's02-owner' } as never,
    memoryCapFn: () => 2,
    coderFn: async (o: { user: string; pinKeyId?: string }) => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      try {
        await sleep(40);
        const files = [['a1.html'], ['b1.html'], ['c1.html'], ['d1.html']][partIndexOf(o.user)];
        return { text: strictFor(files), model: 'm' };
      } finally { concurrent--; }
    },
  } as never);
  assert.ok(result, 'run must happen');
  assert.strictEqual(result.parts.length, 4, `memory cap 2 must not re-deal 4 parts into 2, got ${String(result.parts.length)}`);
  assert.ok(maxConcurrent <= 2, `concurrency stays capped at 2, saw ${String(maxConcurrent)}`);
});

// ---------------------------------------------------------------- M4 ---
await check('M4: a merge/callback throw fails only its part; siblings still merge before return', async () => {
  freshCwd();
  const sessionId = nextSession('m4');
  const parts = [{ title: 'A', files: ['ma.html'] }, { title: 'B', files: ['mb.html'] }];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('m4k1'), fakeKey('m4k2')],
    spareKeys: [], sessionId, execCtx: {
      sessionId,
      onAgentStep: (step: { label: string }) => {
        if (step.label.includes('coder 1/2 wrote')) throw new Error('UI callback exploded');
      },
    } as never,
    coderFn: async (o: { user: string; pinKeyId?: string }) => {
      const i = partIndexOf(o.user);
      if (i === 1) await sleep(60);
      return { text: strictFor(parts[i].files), model: 'm' };
    },
  } as never);
  assert.strictEqual(result.parts.length, 2);
  assert.ok(result.parts.every((p) => p && typeof p.status === 'string'), 'no holes in partResults');
  assert.ok(fs.existsSync(`projects/${sessionId}/mb.html`), 'sibling coder must have merged before the run returns (no detached writes)');
});

await check('M4: a malformed coder result fails its part, not the run', async () => {
  freshCwd();
  const sessionId = nextSession('m4b');
  const parts = [{ title: 'A', files: ['na.html'] }, { title: 'B', files: ['nb.html'] }];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('m4bk1'), fakeKey('m4bk2')],
    spareKeys: [fakeKey('m4bs1', 'groq')],
    sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never,
    coderFn: async (o: { user: string; pinKeyId?: string }) => {
      const i = partIndexOf(o.user);
      if (i === 0) return { text: 12345, model: 'm' } as never;
      return { text: strictFor(parts[i].files), model: 'm' };
    },
  } as never);
  assert.strictEqual(result.parts[1].status, 'done');
  assert.strictEqual(result.parts[0].status, 'failed');
});

// ---------------------------------------------------------------- M5 ---
await check('M5: Stop during the retry merge loop stops the remaining retry writes', async () => {
  freshCwd();
  const sessionId = nextSession('m5');
  let cancelled = false;
  const parts = [{ title: 'A', files: ['ra.html'] }, { title: 'B', files: ['rb.html'] }];
  const callCounts = [0, 0];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('m5k1'), fakeKey('m5k2')],
    spareKeys: [fakeKey('m5s1', 'groq'), fakeKey('m5s2', 'groq')],
    sessionId,
    execCtx: {
      sessionId,
      onAgentStep: (step: { label: string }) => {
        if (step.label.includes('coder 1/2 wrote') && step.label.includes('after retry')) cancelled = true;
      },
    } as never,
    isCancelled: () => cancelled,
    coderFn: async (o: { user: string; pinKeyId?: string }) => {
      const i = partIndexOf(o.user);
      callCounts[i]++;
      return callCounts[i] === 1
        ? { text: 'nothing usable', model: 'm' }
        : { text: strictFor(parts[i].files), model: 'm' };
    },
  } as never);
  assert.ok(fs.existsSync(`projects/${sessionId}/ra.html`), 'first retry merged before Stop');
  assert.ok(!fs.existsSync(`projects/${sessionId}/rb.html`), 'second retry must not write after Stop');
  assert.strictEqual(result.parts[1].status, 'failed');
});

await check('M5: Stop mid-merge stops writing the remaining files of a part', async () => {
  freshCwd();
  const sessionId = nextSession('m5b');
  let cancelled = false;
  const parts = [{ title: 'A', files: ['fa.html', 'fb.html'] }, { title: 'B', files: ['fc.html'] }];
  await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('m5bk1'), fakeKey('m5bk2')],
    spareKeys: [], sessionId,
    execCtx: {
      sessionId,
      onAgentStep: (step: { id: string; output?: string }) => {
        if (step.id.startsWith('parallel_coder_0_') && (step.output ?? '').includes('1/2 files done')) cancelled = true;
      },
    } as never,
    isCancelled: () => cancelled,
    coderFn: async (o: { user: string; pinKeyId?: string }) => ({ text: strictFor(parts[partIndexOf(o.user)].files), model: 'm' }),
  } as never);
  assert.ok(fs.existsSync(`projects/${sessionId}/fa.html`));
  assert.ok(!fs.existsSync(`projects/${sessionId}/fb.html`), 'files after Stop must not be written');
});

// ---------------------------------------------------------------- M6 ---
await check('M6/C18-L3: wave-top lease refresh is skipped inside TTL/2, lease stays live', async () => {
  freshCwd();
  const sessionId = nextSession('m6');
  const parts = [1, 2, 3, 4, 5].map((i) => ({ title: `P${String(i)}`, files: [`w${String(i)}.html`] }));
  const keys = [1, 2, 3, 4, 5].map((i) => fakeKey(`m6k${String(i)}`));
  let firstExpiry = 0;
  let laterExpiry = 0;
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts, keys,
    spareKeys: [], sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never,
    coderFn: async (o: { user: string; pinKeyId?: string }) => {
      const i = partIndexOf(o.user);
      if (i === 0) firstExpiry = (await getKeyLease('gemini', keys[4].key))?.expiresAt ?? 0;
      if (i === 4) laterExpiry = (await getKeyLease('gemini', keys[4].key))?.expiresAt ?? 0;
      await sleep(70);
      return { text: strictFor(parts[i].files), model: 'm' };
    },
  } as never);
  assert.ok(result.parts.every((p) => p.status === 'done'));
  // C18-L3: explicit wave lists honour the TTL/2 skip (the 5-minute
  // timer refreshes before the 10-minute TTL), so wave 2 inside the
  // window keeps the original expiry — still comfortably live.
  assert.ok(firstExpiry > 0 && laterExpiry === firstExpiry && laterExpiry > Date.now() + 60_000,
    `wave-2 lease must stay live without a redundant refresh (first=${String(firstExpiry)} later=${String(laterExpiry)})`);
});

// ---------------------------------------------------------------- L1 ---
await check('L1: concurrent tryRunParallelBuild for one session runs only once', async () => {
  freshCwd();
  const sessionId = nextSession('l1');
  const plan = 'ARCHITECTURE: site.\nPARTS:\n1. A — files: la.html\n2. B — files: lb.html\n';
  let releaseGate: () => void = () => undefined;
  const gate = new Promise<void>((r) => { releaseGate = r; });
  let calls = 0;
  const coderFn = async (o: { user: string }): Promise<{ text: string; model: string }> => {
    calls++;
    await gate;
    return { text: strictFor([['la.html'], ['lb.html']][partIndexOf(o.user)]), model: 'm' };
  };
  const first = tryRunParallelBuild({
    planText: plan, task: 'build', sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never, coderFn,
  } as never);
  await sleep(80);
  const second = await Promise.race([
    tryRunParallelBuild({ planText: plan, task: 'build', sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never, coderFn } as never),
    sleep(400).then(() => 'TIMED-OUT' as const),
  ]);
  releaseGate();
  const firstResult = await first;
  assert.strictEqual(second, null, 'the concurrent second invocation must stay serial');
  assert.ok(firstResult?.ran, 'first invocation runs');
  assert.strictEqual(calls, 2, `exactly one run of 2 coders, got ${String(calls)} calls`);
});

// ---------------------------------------------------------------- L2 ---
await check('L2: closing agent_status is emitted for cancelled-before-launch and on throw', async () => {
  freshCwd();
  const sessionId = nextSession('l2');
  const plan = 'ARCHITECTURE: site.\nPARTS:\n1. A — files: ca.html\n2. B — files: cb.html\n';
  const events: Array<Record<string, unknown>> = [];
  const result = await tryRunParallelBuild({
    planText: plan, task: 'build', sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never,
    isCancelled: () => true,
    sendEvent: (e: Record<string, unknown>) => { events.push(e); },
    coderFn: async () => ({ text: '', model: 'm' }),
  } as never);
  assert.strictEqual(result?.ran, false);
  const statuses = events.filter((e) => e.type === 'agent_status' && e.agent === 'parallel-coder').map((e) => e.status);
  assert.deepStrictEqual(statuses, ['working', 'failed'], `status must be closed, got ${statuses.join(',')}`);

  const sessionId2 = nextSession('l2b');
  const events2: Array<Record<string, unknown>> = [];
  await assert.rejects(tryRunParallelBuild({
    planText: plan, task: 'build', sessionId: sessionId2, execCtx: { sessionId: sessionId2, pairingId: 's02-owner' } as never,
    sendEvent: (e: Record<string, unknown>) => { events2.push(e); },
    // First call is tryRun's gate; the throw lands inside the run,
    // after the working status was emitted.
    memoryCapFn: (() => { let n = 0; return () => { if (++n > 1) throw new Error('cap exploded'); return 4; }; })(),
    coderFn: async () => ({ text: '', model: 'm' }),
  } as never), /cap exploded/);
  const statuses2 = events2.filter((e) => e.type === 'agent_status' && e.agent === 'parallel-coder').map((e) => e.status);
  assert.ok(statuses2.length >= 2 && statuses2[statuses2.length - 1] === 'failed',
    `throw must close the status, got ${statuses2.join(',')}`);
});

// ---------------------------------------------------------------- L3 ---
await check('L3: excess handed keys and unused spares are released', async () => {
  freshCwd();
  const sessionId = nextSession('l3');
  const holder = parallelBuildLeaseHolder(sessionId);
  const excess = fakeKey('l3excess');
  const spare = fakeKey('l3spare', 'groq');
  await leaseKey(excess.provider, excess.key, holder);
  await leaseKey(spare.provider, spare.key, holder);
  const parts = [{ title: 'A', files: ['xa.html'] }, { title: 'B', files: ['xb.html'] }];
  await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('l3k1'), fakeKey('l3k2'), excess],
    spareKeys: [spare], sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never,
    coderFn: async (o: { user: string; pinKeyId?: string }) => ({ text: strictFor(parts[partIndexOf(o.user)].files), model: 'm' }),
  } as never);
  assert.strictEqual(await getKeyLease(excess.provider, excess.key), null, 'excess key lease must be released');
  assert.strictEqual(await getKeyLease(spare.provider, spare.key), null, 'unused spare lease must be released');
});

// ---------------------------------------------------------------- L4 ---
await check('L4: queued wave parts are not shown running', async () => {
  freshCwd();
  const sessionId = nextSession('l4');
  const parts = [1, 2, 3, 4, 5].map((i) => ({ title: `P${String(i)}`, files: [`v${String(i)}.html`] }));
  const steps: Array<{ id: string; status: string }> = [];
  let releaseGate: () => void = () => undefined;
  const gate = new Promise<void>((r) => { releaseGate = r; });
  const run = runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [1, 2, 3, 4, 5].map((i) => fakeKey(`l4k${String(i)}`)),
    spareKeys: [], sessionId,
    execCtx: { sessionId, onAgentStep: (s: { id: string; status: string }) => { steps.push({ id: s.id, status: s.status }); } } as never,
    coderFn: async (o: { user: string; pinKeyId?: string }) => { await gate; return { text: strictFor(parts[partIndexOf(o.user)].files), model: 'm' }; },
  } as never);
  // Poll until the first wave is running (lease IO makes a fixed
  // sleep flaky under load), then sample: part 5 must not be running.
  for (let waited = 0; waited < 5000; waited += 25) {
    if (new Set(steps.filter((s) => s.status === 'running').map((s) => s.id)).size >= 4) break;
    await sleep(25);
  }
  const runningIds = new Set(steps.filter((s) => s.status === 'running').map((s) => s.id));
  releaseGate();
  await run;
  assert.strictEqual(runningIds.size, 4, `only the first wave (4) may show running, saw ${String(runningIds.size)}`);
});

// ---------------------------------------------------------------- L5 ---
await check('L5: rejected retry adds its duration to the part result', async () => {
  freshCwd();
  const sessionId = nextSession('l5');
  const parts = [{ title: 'A', files: ['da.html'] }, { title: 'B', files: ['db.html'] }];
  const counts = [0, 0];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('l5k1'), fakeKey('l5k2')],
    spareKeys: [fakeKey('l5s1', 'groq'), fakeKey('l5s2', 'groq')],
    sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never,
    coderFn: async (o: { user: string; pinKeyId?: string }) => {
      const i = partIndexOf(o.user);
      counts[i]++;
      if (counts[i] === 1) return { text: 'nothing', model: 'm' };
      await sleep(45);
      throw new Error('retry exploded');
    },
  } as never);
  assert.ok(result.parts[0].durationMs >= 40, `retry duration must be counted, got ${String(result.parts[0].durationMs)}ms`);
});

await check('L5: cancelled fulfilled retry adds duration and tokens', async () => {
  freshCwd();
  const sessionId = nextSession('l5b');
  let cancelled = false;
  const parts = [{ title: 'A', files: ['ea.html'] }, { title: 'B', files: ['eb.html'] }];
  const counts = [0, 0];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('l5bk1'), fakeKey('l5bk2')],
    spareKeys: [fakeKey('l5bs1', 'groq'), fakeKey('l5bs2', 'groq')],
    sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never,
    isCancelled: () => cancelled,
    coderFn: async (o: { user: string; pinKeyId?: string }) => {
      const i = partIndexOf(o.user);
      counts[i]++;
      if (counts[i] === 1) return { text: 'nothing', model: 'm' };
      await sleep(30);
      cancelled = true;
      return {
        text: strictFor(parts[i].files), model: 'm',
        usage: { prompt_tokens: 111, completion_tokens: 222, total_tokens: 333 },
      };
    },
  } as never);
  assert.ok(result.parts[0].promptTokens >= 111, `cancelled retry prompt tokens counted, got ${String(result.parts[0].promptTokens)}`);
  assert.ok(result.parts[0].completionTokens >= 222, 'cancelled retry completion tokens counted');
  assert.ok(result.parts[0].durationMs >= 25, 'cancelled retry duration counted');
  assert.ok(!fs.existsSync(`projects/${sessionId}/ea.html`), 'cancelled retry output still discarded');
});

// ---------------------------------------------------------------- L6 ---
await check('L6: alias spellings of one file do not overwrite each other', async () => {
  freshCwd();
  const sessionId = nextSession('l6');
  const parts = [
    { title: 'A', files: ['index.html'] },
    { title: 'B', files: [`projects/${sessionId}/index.html`] },
  ];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('l6k1'), fakeKey('l6k2')],
    spareKeys: [], sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never,
    coderFn: async (o: { user: string; pinKeyId?: string }) => {
      const i = partIndexOf(o.user);
      return { text: strictFor(parts[i].files, i === 0 ? '<h1>first</h1>' : '<h1>second</h1>'), model: 'm' };
    },
  } as never);
  assert.strictEqual(fs.readFileSync(`projects/${sessionId}/index.html`, 'utf-8'), '<h1>first</h1>',
    'the alias part must not overwrite the first writer');
  assert.strictEqual(result.writtenFiles.length, 1, `one file written once, got ${result.writtenFiles.join(',')}`);
});

// ---------------------------------------------------------------- L7 ---
await check('L7: directory paths are rejected/clamped, never returned as directories', async () => {
  freshCwd();
  assert.strictEqual(normalizeCoderPath('src/'), null);
  assert.strictEqual(normalizeCoderPath('projects/'), null);
  assert.ok(!sessionFileTarget('projects/', 'sess-l7').endsWith('/'), 'projects/ must not resolve to a directory');
  assert.ok(!sessionFileTarget('src/', 'sess-l7').endsWith('/'), 'src/ must not resolve to a directory');
  const parts = splitPlanIntoParts(
    'PARTS:\n1. A — files: projects/, a.html\n2. B — files: b.html, c.html\n', 4, 'sess-l7',
  );
  assert.ok(parts);
  assert.ok(!parts.flatMap((p) => p.files).some((f) => f.endsWith('/')),
    `no directory may become a part file, got ${parts.flatMap((p) => p.files).join(',')}`);
});

// ---------------------------------------------------------------- L8 ---
await check('L8/C18-L9: launch-event throw degrades, run settles, leases released', async () => {
  freshCwd();
  const sessionId = nextSession('l8');
  const holder = parallelBuildLeaseHolder(sessionId);
  const k1 = fakeKey('l8k1');
  const k2 = fakeKey('l8k2');
  await leaseKey(k1.provider, k1.key, holder);
  await leaseKey(k2.provider, k2.key, holder);
  // C18-L9: a throwing sendEvent must degrade, never fail the turn —
  // the run settles (empty coder output) and still releases leases.
  await runParallelCoders({
    task: 't', architecture: 'a',
    parts: [{ title: 'A', files: ['ga.html'] }, { title: 'B', files: ['gb.html'] }],
    keys: [k1, k2], spareKeys: [], sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never,
    sendEvent: (e: Record<string, unknown>) => {
      if (String(e.action ?? '').includes('Launching')) throw new Error('event bus exploded');
    },
    coderFn: async () => ({ text: '', model: 'm' }),
  } as never);
  assert.strictEqual(await getKeyLease(k1.provider, k1.key), null, 'key 1 lease released on launch-event throw');
  assert.strictEqual(await getKeyLease(k2.provider, k2.key), null, 'key 2 lease released on launch-event throw');
});

await check('L8/C18-L9: tryRunParallelBuild status-event throw degrades, keys released', async () => {
  freshCwd();
  const sessionId = nextSession('l8b');
  const plan = 'ARCHITECTURE: site.\nPARTS:\n1. A — files: ha.html\n2. B — files: hb.html\n';
  await tryRunParallelBuild({
    planText: plan, task: 'build', sessionId, execCtx: { sessionId, pairingId: 's02-owner' } as never,
    sendEvent: (e: Record<string, unknown>) => {
      if (e.type === 'agent_status' && e.agent === 'parallel-coder' && e.status === 'working') {
        throw new Error('status bus exploded');
      }
    },
    coderFn: async () => ({ text: '', model: 'm' }),
  } as never);
  for (const k of ENV_KEYS) {
    assert.strictEqual(await getKeyLease('gemini', k), null, `assigned key ${k} must be released on throw`);
  }
});

console.log(`\n${String(checks)} checks passed — test-r2p2-s02-parallel-build`);
