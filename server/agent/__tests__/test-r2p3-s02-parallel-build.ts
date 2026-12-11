/**
 * R2 Pass 3 slice S02 (parallel build) — regression tests for all 6
 * findings: M1 reservation accounting in MB (not slots), M2 FIFO +
 * bounded + deadline-aware reservation wait, M3 retry-loop step
 * callback throw must not abort the run, M4 Antigravity adapter must
 * not use/release sibling parts' assigned keys, L1 retry parts leave
 * activeCoders after merge, L2 a wave acquired after Stop launches
 * nothing.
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
process.env.GEMINI_API_KEYS = 'fake-gemini-key-a,fake-gemini-key-b,fake-gemini-key-c,fake-gemini-key-d';
delete process.env.GEMINI_API_KEY;
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const pb = await import('../parallelBuild.ts');
const { runParallelCoders } = pb;
const { antigravityCoderFn } = await import('../antigravityCoder.ts');
const { keyFingerprint } = await import('../keyState.ts');

let checks = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  checks++;
  console.log(`ok - ${name}`);
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
function freshCwd(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p3-s02-'));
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
const nextSession = (tag: string): string => `p3s02-${tag}-${String(++sessionSeq)}`;

// ---------------------------------------------------------------- M1 ---
await check('M1: cap math subtracts reserved MB, not slot count (mixed engines)', async () => {
  freshCwd();
  const capFrom = (pb as Record<string, unknown>).memoryCoderCapFromHeadroom as
    ((headroomMB: number, reservedMB: number, engine?: string, reservedSlots?: number) => number) | undefined;
  assert.strictEqual(typeof capFrom, 'function', 'memoryCoderCapFromHeadroom must exist');
  // Audit proof: headroom 64 MB, one Antigravity slot reserved (64 MB)
  // leaves NOTHING for a chat coder (slot math wrongly gave 2 - 1 = 1).
  assert.strictEqual(capFrom!(64, 64, 'chat'), 0);
  // Two Antigravity slots (128 MB) against 128 MB headroom: chat cap 0
  // (slot math wrongly gave 4 - 2 = 2).
  assert.strictEqual(capFrom!(128, 128, 'chat'), 0);
  // Same-engine sharing unchanged: 128 MB headroom, 64 MB reserved.
  assert.strictEqual(capFrom!(128, 64, 'antigravity'), 1);
  assert.strictEqual(capFrom!(128, 64, 'chat'), 2);
  // Reverse direction is exact now, not merely conservative:
  // 128 MB headroom, one chat slot reserved (32 MB) -> one AG coder fits.
  assert.strictEqual(capFrom!(128, 32, 'antigravity'), 1);
  assert.strictEqual(capFrom!(0, 0, 'chat'), 0);
  // The concurrency clamp is process-wide too: with plentiful
  // headroom, 4 coders already reserved by other runs leave cap 0,
  // and 2 reserved leave at most 2 more.
  assert.strictEqual(capFrom!(4096, 128, 'chat', 4), 0);
  assert.strictEqual(capFrom!(4096, 64, 'chat', 2), 2);
});

await check('M1: a running Antigravity wave reserves 64 MB per coder, released after', async () => {
  freshCwd();
  const reservedMB = (pb as Record<string, unknown>).reservedParallelCoderMB as (() => number) | undefined;
  assert.strictEqual(typeof reservedMB, 'function', 'reservedParallelCoderMB must exist');
  const sessionId = nextSession('m1');
  const parts = [{ title: 'A', files: ['m1a.html'] }, { title: 'B', files: ['m1b.html'] }];
  let releaseGate: () => void = () => undefined;
  const gate = new Promise<void>((r) => { releaseGate = r; });
  let duringMB = -1;
  const run = runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('m1k1'), fakeKey('m1k2')],
    spareKeys: [], sessionId, execCtx: { sessionId } as never,
    coderEngine: 'antigravity',
    coderFn: async (o: { user: string }) => {
      duringMB = reservedMB!();
      await gate;
      return { text: strictFor(parts[partIndexOf(o.user)].files), model: 'm' };
    },
  } as never);
  for (let waited = 0; waited < 5000 && duringMB < 0; waited += 25) await sleep(25);
  releaseGate();
  const result = await run;
  assert.strictEqual(duringMB, 128, `2 Antigravity coders must reserve 128 MB, saw ${String(duringMB)}`);
  assert.strictEqual(reservedMB!(), 0, 'reservation must be released when the wave settles');
  assert.ok(result.parts.every((p) => p.status === 'done'));
});

// ---------------------------------------------------------------- M2 ---
await check('M2: FIFO — a waiting run claims freed slots before the holder\'s next wave', async () => {
  freshCwd();
  const order: string[] = [];
  let releaseGate: () => void = () => undefined;
  const gate = new Promise<void>((r) => { releaseGate = r; });
  const sessionA = nextSession('m2a');
  const partsA = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ title: `A${String(i)}`, files: [`fa${String(i)}.html`] }));
  const runA = runParallelCoders({
    task: 't', architecture: 'a', parts: partsA,
    keys: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => fakeKey(`m2ak${String(i)}`)),
    spareKeys: [], sessionId: sessionA, execCtx: { sessionId: sessionA } as never,
    coderFn: async (o: { user: string }) => {
      const i = partIndexOf(o.user);
      order.push(`A${String(i + 1)}`);
      if (i < 4) await gate;
      return { text: strictFor(partsA[i].files), model: 'm' };
    },
  } as never);
  // Wait until A's first wave (cap 4) is running, then start B: every
  // slot is reserved, so B must queue.
  for (let waited = 0; waited < 5000 && order.length < 4; waited += 25) await sleep(25);
  assert.strictEqual(order.length, 4, `A first wave must be running, saw ${order.join(',')}`);
  const sessionB = nextSession('m2b');
  const partsB = [{ title: 'B1', files: ['fb1.html'] }, { title: 'B2', files: ['fb2.html'] }];
  const runB = runParallelCoders({
    task: 't', architecture: 'a', parts: partsB,
    keys: [fakeKey('m2bk1'), fakeKey('m2bk2')],
    spareKeys: [], sessionId: sessionB, execCtx: { sessionId: sessionB } as never,
    deferOnMemoryCapZero: true,
    coderFn: async (o: { user: string }) => {
      order.push(`B${String(partIndexOf(o.user) + 1)}`);
      return { text: strictFor(partsB[partIndexOf(o.user)].files), model: 'm' };
    },
  } as never);
  await sleep(400); // B reaches the reservation wait and queues
  releaseGate();
  const [resA, resB] = await Promise.all([runA, runB]);
  assert.ok(resA.parts.every((p) => p.status === 'done'), 'A completes');
  assert.ok(resB.parts.every((p) => p.status === 'done'), 'B completes');
  const firstB = order.findIndex((x) => x.startsWith('B'));
  const a5 = order.indexOf('A5');
  assert.ok(firstB >= 0 && a5 >= 0 && firstB < a5,
    `waiting run B must launch before A's second wave, order was ${order.join(',')}`);
});

await check('M2: reservation wait is bounded — a starved run defers instead of waiting for the whole holder run', async () => {
  freshCwd();
  let releaseGate: () => void = () => undefined;
  const gate = new Promise<void>((r) => { releaseGate = r; });
  const sessionA = nextSession('m2ba');
  const partsA = [1, 2, 3, 4].map((i) => ({ title: `A${String(i)}`, files: [`ba${String(i)}.html`] }));
  let aStarted = 0;
  const runA = runParallelCoders({
    task: 't', architecture: 'a', parts: partsA,
    keys: [1, 2, 3, 4].map((i) => fakeKey(`m2bak${String(i)}`)),
    spareKeys: [], sessionId: sessionA, execCtx: { sessionId: sessionA } as never,
    coderFn: async (o: { user: string }) => {
      aStarted++;
      await gate;
      return { text: strictFor(partsA[partIndexOf(o.user)].files), model: 'm' };
    },
  } as never);
  for (let waited = 0; waited < 5000 && aStarted < 4; waited += 25) await sleep(25);
  assert.strictEqual(aStarted, 4);
  const sessionB = nextSession('m2bb');
  let bCalls = 0;
  const started = Date.now();
  const resB = await Promise.race([
    runParallelCoders({
      task: 't', architecture: 'a',
      parts: [{ title: 'B1', files: ['bb1.html'] }, { title: 'B2', files: ['bb2.html'] }],
      keys: [fakeKey('m2bbk1'), fakeKey('m2bbk2')],
      spareKeys: [], sessionId: sessionB, execCtx: { sessionId: sessionB } as never,
      deferOnMemoryCapZero: true,
      reservationWaitMs: 200,
      coderFn: async () => { bCalls++; return { text: '', model: 'm' }; },
    } as never),
    sleep(4000).then(() => 'TIMED-OUT' as const),
  ]);
  releaseGate();
  await runA;
  assert.notStrictEqual(resB, 'TIMED-OUT', 'bounded wait must return while the holder still runs');
  assert.ok(Date.now() - started < 4000, 'deferral must be prompt');
  assert.strictEqual(bCalls, 0, 'a deferred run launches no coders');
  if (resB !== 'TIMED-OUT') {
    assert.ok(resB.parts.every((p) => p.status === 'skipped'), 'deferred parts are skipped for the serial main agent');
    assert.ok(resB.failedFiles.includes('bb1.html'), 'deferred files reported failed');
  }
});

await check('M2: reservation wait honours the turn deadline', async () => {
  freshCwd();
  let releaseGate: () => void = () => undefined;
  const gate = new Promise<void>((r) => { releaseGate = r; });
  const sessionA = nextSession('m2da');
  const partsA = [1, 2, 3, 4].map((i) => ({ title: `A${String(i)}`, files: [`da${String(i)}.html`] }));
  let aStarted = 0;
  const runA = runParallelCoders({
    task: 't', architecture: 'a', parts: partsA,
    keys: [1, 2, 3, 4].map((i) => fakeKey(`m2dak${String(i)}`)),
    spareKeys: [], sessionId: sessionA, execCtx: { sessionId: sessionA } as never,
    coderFn: async (o: { user: string }) => {
      aStarted++;
      await gate;
      return { text: strictFor(partsA[partIndexOf(o.user)].files), model: 'm' };
    },
  } as never);
  for (let waited = 0; waited < 5000 && aStarted < 4; waited += 25) await sleep(25);
  assert.strictEqual(aStarted, 4);
  const sessionB = nextSession('m2db');
  let bCalls = 0;
  const resB = await Promise.race([
    runParallelCoders({
      task: 't', architecture: 'a',
      parts: [{ title: 'B1', files: ['db1.html'] }, { title: 'B2', files: ['db2.html'] }],
      keys: [fakeKey('m2dbk1'), fakeKey('m2dbk2')],
      spareKeys: [], sessionId: sessionB,
      execCtx: { sessionId: sessionB, turnDeadlineMs: Date.now() + 250 } as never,
      deferOnMemoryCapZero: true,
      reservationWaitMs: 60_000,
      coderFn: async () => { bCalls++; return { text: '', model: 'm' }; },
    } as never),
    sleep(4000).then(() => 'TIMED-OUT' as const),
  ]);
  releaseGate();
  await runA;
  assert.notStrictEqual(resB, 'TIMED-OUT', 'deadline-expired waiter must stop waiting');
  assert.strictEqual(bCalls, 0, 'no wave may launch after the turn deadline');
  if (resB !== 'TIMED-OUT') {
    assert.ok(resB.parts.every((p) => p.status === 'skipped'));
  }
});

// ---------------------------------------------------------------- M3 ---
await check('M3: a throwing onAgentStep cannot abort the run in the retry rejected branch', async () => {
  freshCwd();
  const sessionId = nextSession('m3');
  const parts = [{ title: 'A', files: ['m3a.html'] }, { title: 'B', files: ['m3b.html'] }];
  const counts = [0, 0];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('m3k1'), fakeKey('m3k2')],
    spareKeys: [fakeKey('m3s1', 'groq'), fakeKey('m3s2', 'groq')],
    sessionId,
    execCtx: {
      sessionId,
      onAgentStep: () => { throw new Error('UI callback exploded'); },
    } as never,
    coderFn: async (o: { user: string }) => {
      const i = partIndexOf(o.user);
      counts[i]++;
      if (i === 1) return { text: strictFor(parts[1].files), model: 'm' };
      if (counts[i] === 1) return { text: 'nothing usable', model: 'm' };
      throw new Error('retry coder exploded');
    },
  } as never);
  assert.strictEqual(result.parts[1].status, 'done', 'the written part result must survive');
  assert.ok(fs.existsSync(`projects/${sessionId}/m3b.html`), 'already-written file stays reported on disk');
  assert.strictEqual(result.parts[0].status, 'failed');
  assert.ok(result.parts[0].retried, 'the retry ran and is accounted');
  assert.ok(result.writtenFiles.some((f) => f.endsWith('m3b.html')), 'modifiedFiles summary is not lost');
});

await check('M3: a throwing onAgentStep cannot abort the run in the retry cancelled branch', async () => {
  freshCwd();
  const sessionId = nextSession('m3c');
  let cancelled = false;
  const parts = [{ title: 'A', files: ['m3ca.html'] }, { title: 'B', files: ['m3cb.html'] }];
  const counts = [0, 0];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('m3ck1'), fakeKey('m3ck2')],
    spareKeys: [fakeKey('m3cs1', 'groq'), fakeKey('m3cs2', 'groq')],
    sessionId,
    execCtx: {
      sessionId,
      onAgentStep: () => { throw new Error('UI callback exploded'); },
    } as never,
    isCancelled: () => cancelled,
    coderFn: async (o: { user: string }) => {
      const i = partIndexOf(o.user);
      counts[i]++;
      if (counts[i] === 1) return { text: 'nothing usable', model: 'm' };
      cancelled = true;
      return { text: strictFor(parts[i].files), model: 'm' };
    },
  } as never);
  assert.strictEqual(result.parts.length, 2, 'run returns a result instead of throwing');
  assert.ok(!fs.existsSync(`projects/${sessionId}/m3ca.html`), 'cancelled retry output still discarded');
});

// ---------------------------------------------------------------- M4 ---
await check('M4: Antigravity adapter never falls back to a sibling assigned key and never releases the run lease', async () => {
  freshCwd();
  const k1 = fakeKey('m4k1');
  const k2 = fakeKey('m4k2'); // sibling part's assigned key
  const k3 = fakeKey('m4k3'); // unassigned fallback
  const leases: Array<{ key: string; holder: string }> = [];
  const releases: Array<{ key: string; holder: string }> = [];
  const attempts: string[] = [];
  const fn = antigravityCoderFn({
    listGeminiKeys: async () => [k1, k2, k3] as never,
    leaseKeyFn: async (apiKey: string, holder: string) => { leases.push({ key: apiKey, holder }); return true; },
    releaseKeyFn: async (apiKey: string, holder: string) => { releases.push({ key: apiKey, holder }); },
    recordFailureFn: async () => undefined,
    startTask: (async (o: { apiKey: string; snapshotDir: string }) => {
      attempts.push(o.apiKey);
      if (o.apiKey === k1.key) throw new Error('HTTP 429 quota');
      await fs.promises.writeFile(path.join(o.snapshotDir, 'm4.html'), '<h1>ok</h1>', 'utf-8');
      return {
        interactionId: 'int-m4', status: 'completed', snapshotDir: o.snapshotDir,
        usage: { total_input_tokens: 1, total_output_tokens: 1, total_tokens: 2, total_cached_tokens: 0 },
      };
    }) as never,
  });
  const out = await fn({
    system: 's', user: 'u', chain: [], maxTokens: 100, timeoutMs: 90000,
    pinKeyId: k1.id, pinKeyFingerprint: keyFingerprint(k1.key),
    leaseHolder: 'parallel-build:run-x',
    assignedKeyFingerprints: [keyFingerprint(k1.key), keyFingerprint(k2.key)],
  } as never);
  assert.strictEqual(out.keyId, k3.id, 'fallback must skip the sibling assigned key');
  assert.deepStrictEqual(attempts, [k1.key, k3.key], 'sibling key must never be attempted');
  assert.ok(!releases.some((r) => r.key === k1.key),
    'the pinned run lease must NOT be released by the adapter (the run owns it)');
  const k3Release = releases.find((r) => r.key === k3.key);
  assert.ok(k3Release, 'the adapter-acquired fallback lease is released');
  const k3Lease = leases.find((l) => l.key === k3.key);
  assert.ok(k3Lease && k3Lease.holder !== 'parallel-build:run-x',
    'fallback lease must use a per-part holder so sibling fallbacks cannot share it');
  assert.strictEqual(k3Release!.holder, k3Lease!.holder, 'fallback release uses its acquiring holder');
});

await check('M4: Antigravity success on the pinned key leaves the run lease in place', async () => {
  freshCwd();
  const k1 = fakeKey('m4sk1');
  const k2 = fakeKey('m4sk2');
  const releases: string[] = [];
  const fn = antigravityCoderFn({
    listGeminiKeys: async () => [k1, k2] as never,
    leaseKeyFn: async () => true,
    releaseKeyFn: async (apiKey: string) => { releases.push(apiKey); },
    recordFailureFn: async () => undefined,
    startTask: (async (o: { apiKey: string; snapshotDir: string }) => {
      await fs.promises.writeFile(path.join(o.snapshotDir, 'm4s.html'), '<h1>ok</h1>', 'utf-8');
      return {
        interactionId: 'int-m4s', status: 'completed', snapshotDir: o.snapshotDir,
        usage: { total_input_tokens: 1, total_output_tokens: 1, total_tokens: 2, total_cached_tokens: 0 },
      };
    }) as never,
  });
  const out = await fn({
    system: 's', user: 'u', chain: [], maxTokens: 100, timeoutMs: 90000,
    pinKeyId: k1.id, pinKeyFingerprint: keyFingerprint(k1.key),
    leaseHolder: 'parallel-build:run-y',
    assignedKeyFingerprints: [keyFingerprint(k1.key), keyFingerprint(k2.key)],
  } as never);
  assert.strictEqual(out.keyId, k1.id);
  assert.deepStrictEqual(releases, [], 'a finished part must not release its run lease mid-wave');
});

// ---------------------------------------------------------------- L1 ---
await check('L1: heartbeat never flips a merged retry part back to running', async () => {
  freshCwd();
  const sessionId = nextSession('l1');
  // Part B retries into many files so its sequential merge outlasts
  // several heartbeat ticks after part A's retry has merged.
  const bFiles = Array.from({ length: 120 }, (_, i) => `l1b${String(i)}.html`);
  const parts = [{ title: 'A', files: ['l1a.html'] }, { title: 'B', files: bFiles }];
  const counts = [0, 0];
  const steps: Array<{ id: string; status: string; label: string }> = [];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('l1k1'), fakeKey('l1k2')],
    spareKeys: [fakeKey('l1s1', 'groq'), fakeKey('l1s2', 'groq')],
    sessionId,
    execCtx: {
      sessionId,
      onAgentStep: (s: { id: string; status: string; label: string }) => {
        steps.push({ id: s.id, status: s.status, label: s.label });
      },
    } as never,
    heartbeatIntervalMs: 1,
    coderFn: async (o: { user: string }) => {
      const i = partIndexOf(o.user);
      counts[i]++;
      if (counts[i] === 1) return { text: 'nothing usable', model: 'm' };
      return { text: strictFor(parts[i].files), model: 'm' };
    },
  } as never);
  assert.ok(result.parts.every((p) => p.status === 'done'), `both retries done, got ${result.parts.map((p) => p.status).join(',')}`);
  const aId = steps.find((s) => s.label.includes('coder 1/2'))?.id;
  assert.ok(aId, 'part A steps recorded');
  const aDoneIdx = steps.findIndex((s) => s.id === aId && s.status === 'done' && s.label.includes('after retry'));
  assert.ok(aDoneIdx >= 0, 'part A retry completion step recorded');
  const flippedBack = steps.slice(aDoneIdx + 1).filter((s) => s.id === aId && s.status === 'running');
  assert.deepStrictEqual(flippedBack, [],
    `merged retry part must not heartbeat as running again, saw ${String(flippedBack.length)} running steps after done`);
});

// ---------------------------------------------------------------- L2 ---
await check('L2: Stop between waves launches no further coders (cap > 0 branch)', async () => {
  freshCwd();
  const sessionId = nextSession('l2');
  let cancelled = false;
  let calls = 0;
  const parts = [1, 2, 3, 4].map((i) => ({ title: `P${String(i)}`, files: [`l2p${String(i)}.html`] }));
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [1, 2, 3, 4].map((i) => fakeKey(`l2k${String(i)}`)),
    spareKeys: [], sessionId, execCtx: { sessionId } as never,
    deferOnMemoryCapZero: true,
    memoryCapFn: () => 2,
    isCancelled: () => cancelled,
    coderFn: async (o: { user: string }) => {
      calls++;
      cancelled = true; // Stop lands during the first wave
      return { text: strictFor(parts[partIndexOf(o.user)].files), model: 'm' };
    },
  } as never);
  assert.strictEqual(calls, 2, `no coder may launch after Stop, got ${String(calls)} calls`);
  assert.strictEqual(result.parts[2].status, 'skipped');
  assert.strictEqual(result.parts[3].status, 'skipped');
  assert.ok((result.parts[2].failureReason ?? '').includes('cancelled'),
    `deferred-after-Stop reason must name cancellation, got ${String(result.parts[2].failureReason)}`);
});

await check('L2: Stop between waves launches no further coders (direct waves-of-1 branch)', async () => {
  freshCwd();
  const sessionId = nextSession('l2b');
  let cancelled = false;
  let calls = 0;
  const parts = [{ title: 'A', files: ['l2ba.html'] }, { title: 'B', files: ['l2bb.html'] }];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('l2bk1'), fakeKey('l2bk2')],
    spareKeys: [], sessionId, execCtx: { sessionId } as never,
    memoryCapFn: () => 0, // heap-driven 0, direct caller: waves of 1
    isCancelled: () => cancelled,
    coderFn: async (o: { user: string }) => {
      calls++;
      cancelled = true;
      return { text: strictFor(parts[partIndexOf(o.user)].files), model: 'm' };
    },
  } as never);
  assert.strictEqual(calls, 1, `waves-of-1 must not launch after Stop, got ${String(calls)} calls`);
  assert.strictEqual(result.parts[1].status, 'skipped');
});

console.log(`\n${String(checks)} checks passed — test-r2p3-s02-parallel-build`);
