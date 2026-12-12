// RAM B1 — frontend /api/jobs polling gate (750 h protection).
//
// Run: npx tsx server/agent/__tests__/test-ram-job-polling.ts
// Exit 0 on pass, non-zero on failure.
//
// P16-hours.md leak #1: App.tsx polled /api/jobs every 5 s whenever
// a session was selected, with no visibility/idle gate, so an open
// tab kept the API awake indefinitely and could exhaust the shared
// 750 instance-hours. The gate (jobPollNextDelayMs in
// src/lib/frontendCore.ts, wired in App.tsx):
//   - 5 s polling only while a job is queued/working;
//   - paused while document.hidden, resume probe on visibility
//     return (leave/return + completion detection preserved);
//   - stopped entirely when idle (no job, state known), resume
//     probe on interaction (throttled) / visibility / online;
//   - unknown-state retries only up to the idle timeout since last
//     interaction or successful probe;
//   - AUDIT2 F7 / AUDIT3 M10: a KNOWN queued/working job keeps
//     polling past that timeout even while probes keep failing
//     (stopping stranded it undetected), and the probe fetch has a
//     timeout so a hung connection cannot wedge the loop.
//
// The suite is a NEGATIVE CONTROL: it fails on the pre-B1 App.tsx
// (unconditional setInterval poll, no gate helper).

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  JOB_POLL_FETCH_TIMEOUT_MS,
  JOB_POLL_IDLE_TIMEOUT_MS,
  JOB_POLL_INTERVAL_MS,
  JOB_POLL_RESUME_THROTTLE_MS,
  jobPollNextDelayMs,
} from '../../../src/lib/frontendCore';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const app = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf-8');

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const base = {
  hasRunningJob: false,
  stateUnknown: false,
  probeOk: true,
  documentHidden: false,
  msSinceActivityOrSuccess: 0,
};

check('constants: 5 s poll, idle timeout and resume throttle bounded under the 15 min spin-down', () => {
  assert.strictEqual(JOB_POLL_INTERVAL_MS, 5000);
  assert.ok(JOB_POLL_IDLE_TIMEOUT_MS > JOB_POLL_INTERVAL_MS);
  assert.ok(JOB_POLL_IDLE_TIMEOUT_MS < 15 * 60 * 1000, 'retry cap must stop well before spin-down matters');
  assert.ok(JOB_POLL_RESUME_THROTTLE_MS >= JOB_POLL_INTERVAL_MS);
  assert.ok(JOB_POLL_RESUME_THROTTLE_MS < 15 * 60 * 1000);
});

check('running/pending job: poll every 5 s, even after long user idle (completion detection)', () => {
  assert.strictEqual(jobPollNextDelayMs({ ...base, hasRunningJob: true }), JOB_POLL_INTERVAL_MS);
  assert.strictEqual(
    jobPollNextDelayMs({ ...base, hasRunningJob: true, msSinceActivityOrSuccess: 60 * 60 * 1000 }),
    JOB_POLL_INTERVAL_MS,
  );
});

check('idle (no job, state known, probe healthy): polling stops entirely', () => {
  assert.strictEqual(jobPollNextDelayMs(base), null);
  assert.strictEqual(jobPollNextDelayMs({ ...base, msSinceActivityOrSuccess: 60 * 60 * 1000 }), null);
});

check('hidden tab: paused in every state (resume is the visibility-return probe)', () => {
  assert.strictEqual(jobPollNextDelayMs({ ...base, hasRunningJob: true, documentHidden: true }), null);
  assert.strictEqual(jobPollNextDelayMs({ ...base, stateUnknown: true, probeOk: false, documentHidden: true }), null);
  assert.strictEqual(jobPollNextDelayMs({ ...base, documentHidden: true }), null);
});

check('unknown state / failing probe: retries within the idle timeout, then stops', () => {
  const unknown = { ...base, stateUnknown: true, probeOk: false };
  assert.strictEqual(jobPollNextDelayMs(unknown), JOB_POLL_INTERVAL_MS);
  assert.strictEqual(
    jobPollNextDelayMs({ ...unknown, msSinceActivityOrSuccess: JOB_POLL_IDLE_TIMEOUT_MS - 1 }),
    JOB_POLL_INTERVAL_MS,
  );
  assert.strictEqual(
    jobPollNextDelayMs({ ...unknown, msSinceActivityOrSuccess: JOB_POLL_IDLE_TIMEOUT_MS }),
    null,
  );
});

check('F7/M10: known running job keeps polling past 120 s of failing probes', () => {
  const failingRunning = { ...base, hasRunningJob: true, probeOk: false };
  assert.strictEqual(jobPollNextDelayMs(failingRunning), JOB_POLL_INTERVAL_MS);
  assert.strictEqual(
    jobPollNextDelayMs({ ...failingRunning, msSinceActivityOrSuccess: JOB_POLL_IDLE_TIMEOUT_MS }),
    JOB_POLL_INTERVAL_MS,
    'known-running job must not stop at the idle timeout',
  );
  assert.strictEqual(
    jobPollNextDelayMs({ ...failingRunning, msSinceActivityOrSuccess: 60 * 60 * 1000 }),
    JOB_POLL_INTERVAL_MS,
  );
  // Hidden tab still pauses it (visibility-return probe re-syncs).
  assert.strictEqual(
    jobPollNextDelayMs({ ...failingRunning, documentHidden: true, msSinceActivityOrSuccess: 60 * 60 * 1000 }),
    null,
  );
  // Unknown state with NO known job still stops at the timeout.
  assert.strictEqual(
    jobPollNextDelayMs({ ...base, stateUnknown: true, probeOk: false, msSinceActivityOrSuccess: JOB_POLL_IDLE_TIMEOUT_MS }),
    null,
  );
});

check('M10: probe fetch is timeout-bounded (hung fetch cannot wedge the loop)', () => {
  assert.ok(JOB_POLL_FETCH_TIMEOUT_MS > JOB_POLL_INTERVAL_MS);
  assert.ok(JOB_POLL_FETCH_TIMEOUT_MS < 15 * 60 * 1000);
  assert.ok(app.includes('new AbortController()'), 'probe must carry an abort signal');
  assert.ok(app.includes("fetch('/api/jobs', { signal: probeAbort.signal })"),
    '/api/jobs fetch must use the abort signal');
  assert.ok(app.includes('setTimeout(() => probeAbort.abort(), JOB_POLL_FETCH_TIMEOUT_MS)'),
    'probe abort must be armed with the fetch timeout');
  assert.ok(app.includes('clearTimeout(probeTimer)'), 'probe timer must be cleared on settle');
});

check('App.tsx: no unconditional /api/jobs interval remains', () => {
  assert.ok(!app.includes('setInterval(() => { void refreshRunningJob(); }, 5000)'),
    'the pre-B1 unconditional 5 s interval must be gone');
  assert.ok(app.includes('jobPollNextDelayMs({'), 'probe results must go through the gate');
  assert.ok(app.includes('documentHidden: document.hidden'), 'gate must see tab visibility');
});

check('App.tsx: pause on hidden, resume on visibility/interaction/online', () => {
  assert.ok(app.includes("document.addEventListener('visibilitychange', onVisibilityChange)"));
  assert.ok(app.includes("window.addEventListener('pointerdown', onInteraction)"));
  assert.ok(app.includes("window.addEventListener('keydown', onInteraction)"));
  assert.ok(app.includes("window.addEventListener('online', onOnline)"));
  assert.ok(app.includes('JOB_POLL_RESUME_THROTTLE_MS'), 'interaction resume must be throttled');
  // Listeners and timer are cleaned up with the session effect.
  assert.ok(app.includes("document.removeEventListener('visibilitychange', onVisibilityChange)"));
  assert.ok(app.includes("window.removeEventListener('pointerdown', onInteraction)"));
  assert.ok(app.includes("window.removeEventListener('keydown', onInteraction)"));
  assert.ok(app.includes("window.removeEventListener('online', onOnline)"));
});

check('App.tsx: discovery probe on session select + unknown-state block preserved', () => {
  assert.ok(app.includes('probe(true);'), 'initial/leave-return discovery probe must run');
  assert.ok(app.includes('setJobStateUnknown(currentSessionId)'),
    'sends must stay blocked until the first probe for a session settles');
  assert.ok(app.includes("j.status === 'queued' || j.status === 'working'"),
    'queued/working jobs are the running set');
});

console.log(`\n${passed} checks passed`);
