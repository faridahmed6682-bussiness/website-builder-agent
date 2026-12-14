// FreeAI keyless free tier — INTEGRATION wiring (S1+S3+S4 merge).
// Pins the cross-slice contracts the slice tests cannot see:
// single admission owner (route admits, orchestrator must not
// re-admit), clientIp/freeTier* server-side only, public status
// shape, {code,messageBn} refusal contract S3->orchestrator->UI,
// jobs/voice/live gates, upstream breaker wiring, worker-budget
// verify skip, render.yaml API-only secrets, and the no-fallback
// invariant (a FreeAI failure never reaches owner/env keys).
//
// Run: npx tsx server/agent/__tests__/test-freeai-integration.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  admitFreeTurn,
  freeTierUsageSnapshot,
  freeTierVisitorStatus,
  noteFreeTierUpstreamFailure,
  recordFreeBuildEscalation,
  recordFreeTurnUsage,
  releaseFreeSlot,
  resetFreeTierCapsForTests,
  FREE_TIER_MESSAGES,
} from '../freeTierCaps.ts';
import { evaluateFreeTierEligibility } from '../freeAi.ts';
import { freeProviderChatOnce, FREE_TIER_UNAVAILABLE_CODE, resetFreeProvidersForTests } from '../freeProviders.ts';
import { FREE_TIER_CODES, parseFreeTierStatus, parseFreeTierErrorFields } from '../../../src/lib/freeTier.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(REPO, rel), 'utf-8');
const serverTs = read('server.ts');
const orchestratorTs = read('server/agent/apiOrchestrator.ts');
const voiceLiveTs = read('server/agent/voiceLive.ts');
const renderYaml = read('render.yaml');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const T0 = Date.UTC(2026, 11, 13, 6, 0, 0); // Dhaka noon
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeai-integration-'));
let fileSeq = 0;
function setup(overrides: Record<string, string> = {}): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('FREE_TIER_') || key.startsWith('FREE_PROVIDER_') || key === 'FREEAI_API_TOKEN') Reflect.deleteProperty(process.env, key);
  }
  fileSeq += 1;
  process.env.FREEAI_API_TOKEN = 'test-token-not-a-secret';
  process.env.FREE_TIER_USAGE_FILE = path.join(tmpDir, `usage-${String(fileSeq)}.json`);
  process.env.FREE_TIER_IDENTITY_SALT = 'test-salt';
  process.env.FREE_TIER_AWAKE_TAIL_MS = '0';
  for (const [k, v] of Object.entries(overrides)) process.env[k] = v;
  resetFreeTierCapsForTests();
}
const PAIR = 'a'.repeat(32);

// --- public status (S4 contract) -------------------------------------------
await check('status: no lane configured => unavailable; enabled => NO TURN LIMIT nulls', () => {
  setup();
  delete process.env.FREEAI_API_TOKEN;
  // Keyless lanes would keep the tier up; park them to pin the
  // no-lane-configured state.
  for (const id of ['KILO', 'UNCLOSEAI', 'POLLINATIONS', 'AIHORDE']) {
    process.env[`FREE_PROVIDER_${id}_ENABLED`] = 'false';
  }
  resetFreeTierCapsForTests();
  const off = freeTierVisitorStatus({ pairingId: PAIR, ip: '1.2.3.4', uid: null }, { nowMs: T0 });
  assert.equal(off.available, false);
  setup();
  const on = freeTierVisitorStatus({ pairingId: PAIR, ip: '1.2.3.4', uid: null }, { nowMs: T0 });
  assert.equal(on.available, true);
  assert.equal(on.dailyLimit, null);
  assert.equal(on.remainingToday, null);
  assert.equal(on.resetsAt, null);
  // The exact payload server.ts sends parses in the S4 UI helper.
  const parsed = parseFreeTierStatus({
    freeTierAvailable: on.available,
    dailyLimit: on.dailyLimit,
    remainingToday: on.remainingToday,
    resetsAt: on.resetsAt,
  });
  assert.deepEqual(parsed, { available: true });
});

await check('status: admission never decrements a limit; breaker closes the tier', () => {
  // FreeAI-only isolation: with other lanes up the tier stays
  // open on surviving lanes (per-lane breaker).
  setup({ FREE_PROVIDER_KILO_ENABLED: 'false', FREE_PROVIDER_UNCLOSEAI_ENABLED: 'false',
    FREE_PROVIDER_POLLINATIONS_ENABLED: 'false', FREE_PROVIDER_AIHORDE_ENABLED: 'false' });
  const admission = admitFreeTurn({ pairingId: PAIR, ip: '1.2.3.4', uid: null, isBuild: false }, { nowMs: T0 });
  assert.equal(admission.ok, true);
  const after = freeTierVisitorStatus({ pairingId: PAIR, ip: '1.2.3.4', uid: null }, { nowMs: T0 });
  assert.equal(after.remainingToday, null);
  assert.equal(after.available, true, 'B11-L5: busy slot does not flicker available off');
  assert.equal(after.busy, true, 'busy reported separately');
  releaseFreeSlot(admission.slotId);
  assert.equal(freeTierVisitorStatus({ pairingId: PAIR, ip: '1.2.3.4', uid: null }, { nowMs: T0 }).available, true);
  noteFreeTierUpstreamFailure({ status: 429, retryAfterSeconds: 600 }, { nowMs: T0 });
  const closed = freeTierVisitorStatus({ pairingId: PAIR, ip: '1.2.3.4', uid: null }, { nowMs: T0 });
  assert.equal(closed.available, false);
});

// --- single admission owner -------------------------------------------------
await check('route admission + usage record charges exactly once, slot release idempotent', () => {
  setup();
  // Route admits (chat), orchestrator records tokens with the slot
  // and the route settle-release runs too: one turn, one charge.
  const admission = admitFreeTurn({ pairingId: PAIR, ip: '1.2.3.4', uid: null, isBuild: false }, { nowMs: T0 });
  assert.equal(admission.ok, true);
  recordFreeTurnUsage({ pairingId: PAIR, ip: '1.2.3.4', uid: null, tokens: 1234, slotId: admission.slotId }, { nowMs: T0 });
  assert.equal(releaseFreeSlot(admission.slotId), false); // already released
  const snap = freeTierUsageSnapshot({ nowMs: T0 });
  assert.equal(snap.turns, 1);
  assert.equal(snap.builds, 0);
  assert.equal(snap.tokens, 1234);
  assert.equal(snap.activeFreeTurns, 0);
});

await check('build escalation is metrics only, never refused for count', () => {
  setup({ FREE_TIER_PAIRING_BUILDS_DAY: '1' });
  const admission = admitFreeTurn({ pairingId: PAIR, ip: '1.2.3.4', uid: null, isBuild: false }, { nowMs: T0 });
  assert.equal(admission.ok, true);
  const esc = recordFreeBuildEscalation({ pairingId: PAIR, ip: '1.2.3.4', uid: null, isBuild: true }, { nowMs: T0 });
  assert.equal(esc.ok, true);
  const esc2 = recordFreeBuildEscalation({ pairingId: PAIR, ip: '1.2.3.4', uid: null, isBuild: true }, { nowMs: T0 });
  assert.equal(esc2.ok, true, 'no build cap');
  const snap = freeTierUsageSnapshot({ nowMs: T0 });
  assert.equal(snap.turns, 1);
  assert.equal(snap.builds, 2);
  releaseFreeSlot(admission.slotId);
});

await check('orchestrator does not re-admit a route-admitted turn (source pin)', () => {
  const slotBranch = orchestratorTs.indexOf('if (req.freeTierSlotId)');
  const admitCall = orchestratorTs.indexOf('const admission = admitFreeTurn({');
  assert.ok(slotBranch > 0 && admitCall > slotBranch, 'slot branch must precede deferred admission');
  assert.ok(orchestratorTs.includes('recordFreeBuildEscalation({'));
  assert.ok(orchestratorTs.includes('slotId: freeTierSlotId'));
  assert.ok(serverTs.includes('freeTierSlotId: freeSlotId, freeTierIsBuild: freeAdmissionIsBuild'));
});

// --- server-side-only identity fields ---------------------------------------
await check('clientIp/freeTier* are server-set only, never parsed from the body', () => {
  assert.ok(serverTs.includes('clientIp: req.ip ?? null'));
  const parser = serverTs.slice(
    serverTs.indexOf('export function parseOrchestratedChatRequest'),
    serverTs.indexOf('function toAsyncHandler'),
  );
  for (const field of ['clientIp', 'freeTier', 'pairingId']) {
    assert.ok(!parser.includes(`body.${field}`), `parser must not read body.${field}`);
  }
});

// --- refusal contract S3 -> orchestrator -> UI ------------------------------
await check('every server refusal code is known to the UI with a Bengali message', () => {
  for (const code of Object.keys(FREE_TIER_MESSAGES)) {
    assert.ok((FREE_TIER_CODES as readonly string[]).includes(code), code);
    const fields = parseFreeTierErrorFields({ code, messageBn: FREE_TIER_MESSAGES[code as keyof typeof FREE_TIER_MESSAGES].bn });
    assert.ok(fields && fields.messageBn, code);
  }
  assert.ok(serverTs.includes("code: admission.code"));
  assert.ok(orchestratorTs.includes('code: freeTierRefusalCode, messageBn:'));
});

// --- jobs / voice / live gates ----------------------------------------------
await check('jobs, voice transcribe/speak and live-call are gated for free-tier callers', () => {
  assert.ok(serverTs.includes('async function freeTierOnlyCaller'));
  assert.ok(serverTs.includes('if (!freeTierEnabled()) return false;'));
  const jobsGate = serverTs.indexOf('FREE_TIER_JOBS_MESSAGE_BN');
  const createJobCall = serverTs.indexOf('job = await createJob(');
  assert.ok(jobsGate > 0 && jobsGate < createJobCall);
  assert.ok(serverTs.includes('FREE_TIER_VOICE_MESSAGE_BN'));
  assert.ok(serverTs.includes('freeTierVoiceGate: (upgradeReq) => voiceCallerGated(upgradeReq)'));
  assert.ok(voiceLiveTs.includes('deps.freeTierVoiceGate'));
  // Eligibility itself also refuses jobs (defence in depth).
  const jobEligibility = evaluateFreeTierEligibility({
    configured: true, pairingId: PAIR, ownerKey: PAIR, isOwner: false,
    isAdmin: false, hasConfiguredKeys: false, poolReadFailed: false, isJob: true,
  });
  assert.equal(jobEligibility.eligible, false);
});

// --- upstream breaker wiring + no owner-pool fallback -----------------------
await check('upstream failure/success are noted on casual and task paths', () => {
  assert.ok(orchestratorTs.includes('noteFreeTierUpstreamFailure({'));
  assert.ok(orchestratorTs.includes('noteFreeTierUpstreamSuccess()'));
  assert.ok(orchestratorTs.includes('isFreeAiKeyId(key.id)'));
});

await check('no owner-pool fallback: studio fallback and escalation stay off free turns', () => {
  assert.ok(orchestratorTs.includes('if (!succeeded && !freeTierTurn && !wasCancelledBeforeFallback'));
  // Eligibility: owner/admin/has-keys/legacy all denied.
  const base = {
    configured: true, pairingId: PAIR, ownerKey: PAIR, isOwner: false,
    isAdmin: false, hasConfiguredKeys: false, poolReadFailed: false, isJob: false,
  };
  assert.equal(evaluateFreeTierEligibility(base).eligible, true);
  assert.equal(evaluateFreeTierEligibility({ ...base, isOwner: true }).eligible, false);
  assert.equal(evaluateFreeTierEligibility({ ...base, isAdmin: true }).eligible, false);
  assert.equal(evaluateFreeTierEligibility({ ...base, hasConfiguredKeys: true }).eligible, false);
  // Signed-in, keys configured but none usable => free lanes.
  assert.equal(evaluateFreeTierEligibility({ ...base, hasConfiguredKeys: true, hasUsableOwnKeys: false }).eligible, true);
  // Toggle opt-in with usable keys => free; owner/admin still denied.
  assert.equal(evaluateFreeTierEligibility({ ...base, hasConfiguredKeys: true, hasUsableOwnKeys: true, useFreeLanesOptIn: true }).eligible, true);
  assert.equal(evaluateFreeTierEligibility({ ...base, isOwner: true, useFreeLanesOptIn: true }).eligible, false);
  assert.equal(evaluateFreeTierEligibility({ ...base, isAdmin: true, useFreeLanesOptIn: true }).eligible, false);
  assert.equal(evaluateFreeTierEligibility({ ...base, isJob: true, useFreeLanesOptIn: true }).eligible, false);
  assert.equal(evaluateFreeTierEligibility({ ...base, pairingId: null, ownerKey: 'legacy' }).eligible, false);
  assert.equal(evaluateFreeTierEligibility({ ...base, configured: false }).eligible, false);
});

await check('FreeAI failure throws the unavailable code and only ever calls FreeAI', async () => {
  const urls: string[] = [];
  const fetchFn = (async (url: string) => {
    urls.push(String(url));
    return new Response('nope', { status: 503 });
  }) as typeof fetch;
  resetFreeProvidersForTests();
  await assert.rejects(
    freeProviderChatOnce({ user: 'hi', env: { FREEAI_API_TOKEN: 'test-token-not-a-secret', FREE_PROVIDER_KILO_ENABLED: 'false', FREE_PROVIDER_UNCLOSEAI_ENABLED: 'false', FREE_PROVIDER_POLLINATIONS_ENABLED: 'false', FREE_PROVIDER_AIHORDE_ENABLED: 'false' }, fetchFn }),
    (err: unknown) => (err as { code?: string }).code === FREE_TIER_UNAVAILABLE_CODE,
  );
  assert.ok(urls.length > 0);
  assert.ok(urls.every((u) => u.startsWith('https://www.freeai.com/api/v1/')), urls.join(','));
});

// --- worker budget / verify --------------------------------------------------
await check('free turns never wake the worker (verify skipped, no ping/MCP/parallel)', () => {
  assert.ok(orchestratorTs.includes('freeTierWorkerBudgetAvailable()'));
  assert.ok(orchestratorTs.includes('!isConversationalPrompt && !freeTierCandidate && Date.now() - lastWorkerPingAtMs'));
  assert.ok(orchestratorTs.includes('multiAgent: freeTierCandidate ? false : multiAgent'));
});

// --- render.yaml --------------------------------------------------------------
await check('render.yaml: FreeAI env on the API service only, worker spec intact', () => {
  const workerAt = renderYaml.indexOf('name: website-builder-worker');
  assert.ok(workerAt > 0);
  const apiBlock = renderYaml.slice(0, workerAt);
  const workerBlock = renderYaml.slice(workerAt);
  for (const key of ['FREEAI_API_TOKEN', 'FREE_TIER_IDENTITY_SALT', 'ZAI_API_KEY',
    'AGNES_API_KEY', 'REQUESTY_API_KEY', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_WORKERS_AI_TOKEN']) {
    assert.ok(apiBlock.includes(`- key: ${key}\n        sync: false`), key);
    assert.ok(!workerBlock.includes(key), `${key} must not reach the worker`);
  }
  assert.ok(workerBlock.includes('startCommand: node --max-old-space-size=256 --max-semi-space-size=8 dist-server/worker.js'));
  assert.ok(workerBlock.includes('healthCheckPath: /internal/health'));
});

console.log(`\nfreeai-integration: ${String(passed)} checks passed`);

await check('security audit regressions: admin bearer, no-worker search, mint throttle, mirror honour', () => {
  const serverTs = read('server.ts');
  const nexusTs = read('server/agent/nexusTools.ts');
  // 1: admin derived from verified token profile in orchestrator.
  assert.ok(orchestratorTs.includes("roleForEmail(profile.email, profile.email_verified) === 'admin'"));
  // 2: free web_search skips worker leg.
  assert.ok(nexusTs.includes('noWorker: isFreeTierExecCtx(execCtx)'));
  // 4: unknown presented pairing IDs are not trusted as-is.
  assert.ok(serverTs.includes('listPairings().some((entry) => entry.id === presentedId)'));
  // 6: route honours ensureFreeTierCapsReady return.
  assert.ok(serverTs.includes('const capsReady = await ensureFreeTierCapsReady();'));
});
