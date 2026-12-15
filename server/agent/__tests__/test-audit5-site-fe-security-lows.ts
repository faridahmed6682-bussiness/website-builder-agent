// Audit5 pass1 FIX slice — SITE frontend + security lows.
// Behavioural for the pure libs (stop intent, action-event dedupe,
// no-progress, secret deny-list); source pins for React wiring and
// the server fetch/git/tar call sites that cannot run without a DOM
// or a live provider.
//
// Run: npx tsx server/agent/__tests__/test-audit5-site-fe-security-lows.ts

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isStopRequest } from '../../../src/lib/stopRequest';
import {
  appendActivityLog,
  dedupeActionSteps,
  isIdenticalActionStep,
  noProgressSeconds,
} from '../../../src/lib/actionEvents';
import { isSecretBasename, isSecretPath } from '../secretDenyList.ts';
import { isSecretFileName } from '../../worker/verifyExecutor.ts';
import type { ActionStep } from '../../../src/types/secrets';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '../../..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---- stop intent: short imperative only -----------------------------------
await check('stop: short imperatives still stop', () => {
  for (const text of [
    'stop', 'please stop the work', 'cancel', 'please cancel the build',
    'stop running', 'stop it now please', 'cancel koro', 'kaj bondho koro',
    'বন্ধ করো', 'কাজ বন্ধ করো', 'কাজটা বন্ধ করুন', 'থামো', 'এখনই থামাও',
    'না, বন্ধ করো', "stop, don't cancel the other one", 'STOP!',
  ]) {
    assert.strictEqual(isStopRequest(text), true, text);
  }
});

await check('stop: instructions mentioning stop/cancel do not cancel work', () => {
  for (const text of [
    'add a cancel button to the checkout page',
    'make the stop button red and bigger',
    'build a website where users can cancel orders and stop subscriptions',
    'stop button banaw',
    'বন্ধ করার বাটন যোগ করো',
    'থামার বাটন বানাও',
    'একটা ওয়েবসাইট বানাও যেখানে অর্ডার বন্ধ করা যাবে',
    'stopwatch', 'non-stop building', 'stopped', 'the build stopped working, fix it',
    "don't stop, keep going", 'never ever stop', 'বন্ধ করো না, চালিয়ে যাও',
    'bondho koro na', 'cancel order feature add koro please ekhon',
  ]) {
    assert.strictEqual(isStopRequest(text), false, text);
  }
});

// ---- action-event dedupe + no-progress ------------------------------------
await check('dedupe: consecutive identical steps collapse, repeats later stay', () => {
  const a: ActionStep = { id: '1', kind: 'tool', label: 'read file', status: 'done', toolName: 'view_file', timestamp: 100 };
  const replay: ActionStep = { ...a, id: '2' };
  const b: ActionStep = { id: '3', kind: 'tool', label: 'edit file', status: 'done', timestamp: 200 };
  const laterRepeat: ActionStep = { ...a, id: '4', timestamp: 300 };
  assert.strictEqual(isIdenticalActionStep(a, replay), true);
  assert.strictEqual(isIdenticalActionStep(a, laterRepeat), false, 'different timestamp = different event');
  assert.deepStrictEqual(
    dedupeActionSteps([a, replay, b, laterRepeat]).map((s) => s.id),
    ['1', '3', '4'],
  );
});

await check('dedupe: activity log collapses consecutive duplicates, capped', () => {
  const once = appendActivityLog([], 'working');
  assert.strictEqual(appendActivityLog(once, 'working'), once, 'same ref, no re-render');
  assert.deepStrictEqual(appendActivityLog(once, 'done'), ['working', 'done']);
  const big = Array.from({ length: 130 }, (_, i) => `line ${String(i)}`);
  assert.strictEqual(appendActivityLog(big, 'new').length, 120);
});

await check('no-progress: banner only after the silence threshold', () => {
  assert.strictEqual(noProgressSeconds(0, 44_000), null);
  assert.strictEqual(noProgressSeconds(0, 45_000), 45);
  assert.strictEqual(noProgressSeconds(10_000, 130_000), 120);
  assert.strictEqual(noProgressSeconds(Number.NaN, 130_000), null);
});

// ---- secret deny-list additions -------------------------------------------
await check('deny-list: pairings / browser-profile key / google-identity', () => {
  for (const name of [
    'pairings.json', 'pairings.json.corrupt-123', 'data/pairings.json',
    'browser-profile-enc-key', 'browser-profile-enc-key.corrupt-9',
    'google-identity.json', 'google-identity-abc123.json',
    'data/google-identity-pairing42.json', 'GOOGLE-IDENTITY-X.JSON',
  ]) {
    assert.strictEqual(isSecretPath(name), true, name);
    assert.strictEqual(isSecretFileName(name.split('/').pop() as string), true, name);
  }
  for (const name of ['google-identity.ts', 'pairings.ts', 'identity.json', 'index.html']) {
    assert.strictEqual(isSecretBasename(name), false, name);
  }
});

// ---- frontend wiring pins --------------------------------------------------
await check('frontend: no hardcoded Gemini model name in action history', () => {
  const coder = read('src/components/GoogleAIStudioCoderView.tsx');
  assert.ok(!/modelName=\{[^}]*Gemini/.test(coder), 'hardcoded Gemini modelName fallback must be gone');
  assert.ok(coder.includes("'Auto chain (free / key)'"));
  assert.ok(coder.includes("'Model not recorded'"), 'historical steps must not borrow the current model');
});

await check('frontend: h-dvh + safe-area, no h-screen', () => {
  const coder = read('src/components/GoogleAIStudioCoderView.tsx');
  const app = read('src/App.tsx');
  const boundary = read('src/components/ErrorBoundary.tsx');
  for (const [name, src] of [['coder', coder], ['app', app], ['boundary', boundary]] as const) {
    assert.ok(!/\bh-screen\b|\bmin-h-screen\b/.test(src), `${name} still uses h-screen`);
  }
  assert.ok(coder.includes('h-dvh pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]'));
  assert.ok(app.includes('h-dvh pt-[env(safe-area-inset-top)]'));
});

await check('frontend: error box dismiss + role=alert', () => {
  const coder = read('src/components/GoogleAIStudioCoderView.tsx');
  const app = read('src/App.tsx');
  assert.ok(coder.includes('<div role="alert" className="max-w-2xl'));
  assert.ok(coder.includes('onDismissError'));
  assert.ok(app.includes('onDismissError={() => { setError(null); }}'));
});

await check('frontend: selector loading/stale badge + selectedModel rollback', () => {
  const coder = read('src/components/GoogleAIStudioCoderView.tsx');
  assert.ok(coder.includes('Loading live models'));
  assert.ok(coder.includes('Live list unavailable'));
  assert.ok(coder.includes('setModelsStale(true)'));
  assert.ok(coder.includes('const prevSelectedModel = effectiveModelRef.current;'));
  assert.ok(coder.includes('setSelectedModel?.(prevSelectedModel);'));
});

await check('frontend: preview remount only on explicit refresh', () => {
  const coder = read('src/components/GoogleAIStudioCoderView.tsx');
  const app = read('src/App.tsx');
  const sandpack = read('src/components/SandpackPreview.tsx');
  assert.ok(coder.includes("key={`${currentSessionId ?? ''}-${String(previewRefreshNonce)}`}"));
  assert.ok(coder.includes('refreshNonce={previewRefreshNonce}'));
  assert.ok(!coder.includes('key={previewKey}'));
  assert.ok(app.includes('previewRefreshNonce'));
  assert.ok(!/key=\{`(?:mob|desk)[^`]*previewKey/.test(app), 'App preview key must not use previewKey');
  assert.ok(sandpack.includes('const providerKey = `${sessionKey}:${prepared.entry}:${depsHash}`;'));
  assert.ok(sandpack.includes('sandpack.deleteFile(oldPath, false)'));
});

await check('frontend: dedupe + no-progress banner wired', () => {
  const accordion = read('src/components/ActionHistoryAccordion.tsx');
  const app = read('src/App.tsx');
  assert.ok(accordion.includes('dedupeActionSteps(steps)'));
  assert.ok(accordion.includes('No new progress for'));
  assert.ok(app.includes('appendActivityLog(prev, action)'));
  assert.ok(app.includes('isIdenticalActionStep(lastStep, step)'));
});

// ---- security-low pins -----------------------------------------------------
await check('security: every server git call uses gitHardenedEnv', () => {
  const server = read('server.ts');
  const gemini = read('server/agent/geminiService.ts');
  const gitLines = `${server}\n${gemini}`.split('\n')
    .filter((l) => /exec(File)?Promise\('git|execPromise\('git/.test(l));
  assert.ok(gitLines.length > 10, `expected many git call sites, got ${String(gitLines.length)}`);
  for (const line of gitLines) {
    assert.ok(line.includes('gitHardenedEnv'), `unhardened git call: ${line.trim().slice(0, 120)}`);
  }
});

await check('security: credentialed fetches use redirect error', () => {
  const pins: Array<[string, string]> = [
    ['server/router/providers.ts', "redirect: 'error', // Audit5: credentialed stream leg"],
    ['server/agent/llmClient.ts', "redirect: 'error', // Audit5: Bearer"],
    ['server/agent/firebaseConnect.ts', "redirect: 'error'"],
    ['server/agent/antigravity.ts', "redirect: 'error', // Audit5: x-goog-api-key"],
    ['server/agent/renderApi.ts', "redirect: 'error', // Audit5: Bearer"],
    ['server/agent/freeProviders.ts', 'lane Bearer credential must never ride a redirect'],
    ['server/agent/modelChain.ts', "redirect: 'error', // Audit5: Bearer"],
    ['server/agent/apiOrchestrator.ts', "redirect: 'error' }); // Audit5"],
    ['server/agent/deployService.ts', "redirect: 'error', signal: AbortSignal.timeout(30_000)"],
    ['server/agent/geminiService.ts', 'server-token header must never ride a redirect'],
  ];
  for (const [file, pin] of pins) {
    assert.ok(read(file).includes(pin), `${file} missing ${pin}`);
  }
  const free = read('server/agent/freeProviders.ts');
  assert.strictEqual(free.split("redirect: 'error'").length - 1, 4, 'all 4 lane fetches');
  const render = read('server/agent/renderApi.ts');
  assert.strictEqual(render.split("redirect: 'error'").length - 1, 2, 'both Render fetches');
});

await check('security: tar children get scrubbed env', () => {
  const anti = read('server/agent/antigravity.ts');
  assert.ok(anti.includes('import { scrubbedChildEnv } from "./childEnv.ts";'));
  assert.strictEqual(anti.split('env: scrubbedChildEnv(),').length - 1, 2, 'listing + extraction');
});

if (failures.length > 0) {
  console.error(`audit5-site-fe-security-lows: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`audit5-site-fe-security-lows: all ${String(checks)} checks passed`);
