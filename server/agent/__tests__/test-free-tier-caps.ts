// FreeAI keyless free tier caps — NO TURN LIMIT (owner order
// 2026-12-14): admission matrix, persistence, owner bypass,
// legacy denial, concurrency 1, owner priority, upstream
// breaker. Turn/build/burst/token/awake counts never refuse.
//
// Run: npx tsx server/agent/__tests__/test-free-tier-caps.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  admitFreeTurn,
  dhakaDayKey,
  freeTierCapsConfig,
  freeTierEnabled,
  flushFreeTierPersist,
  freeTierUsageSnapshot,
  freeTierWorkerBudgetAvailable,
  mergeFreeTierUsageStates,
  noteFreeTierOwnerTurnEnd,
  noteFreeTierOwnerTurnStart,
  noteFreeTierUpstreamFailure,
  recordFreeBuildEscalation,
  recordFreeTurnUsage,
  releaseFreeSlot,
  resetFreeTierCapsForTests,
  shouldApplyFreeTierCaps,
  validateFreeTierUsageState,
} from '../freeTierCaps.ts';
import {
  isOwnerPairing,
  registerPairing,
  resetPairingRegistryForTests,
  setPairingRegistryFileForTests,
} from '../pairingRegistry.ts';

const failures: string[] = [];
let checks = 0;
function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name} — ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Dhaka noon on 2026-12-13 (06:00 UTC).
const T0 = Date.UTC(2026, 11, 13, 6, 0, 0);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'free-tier-caps-'));
let fileSeq = 0;

function setup(overrides: Record<string, string> = {}): string {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('FREE_TIER_') || key.startsWith('FREE_PROVIDER_') || key === 'FREEAI_API_TOKEN') Reflect.deleteProperty(process.env, key);
  }
  fileSeq += 1;
  const file = path.join(tmpDir, `usage-${String(fileSeq)}.json`);
  process.env.FREEAI_API_TOKEN = 'test-token-not-a-secret';
  process.env.FREE_TIER_USAGE_FILE = file;
  process.env.FREE_TIER_IDENTITY_SALT = 'test-salt';
  process.env.FREE_TIER_AWAKE_TAIL_MS = '0';
  for (const [k, v] of Object.entries(overrides)) process.env[k] = v;
  resetFreeTierCapsForTests();
  return file;
}

const PAIR_A = 'a'.repeat(32);
const PAIR_B = 'b'.repeat(32);
const PAIR_C = 'c'.repeat(32);

function admitOk(input: Parameters<typeof admitFreeTurn>[0], nowMs = T0): string {
  const admission = admitFreeTurn(input, { nowMs });
  assert.equal(admission.ok, true, `expected admit ok, got ${String(admission.code)}`);
  assert.ok(admission.slotId);
  return admission.slotId;
}

function main(): void {
  check('enabled matrix: any lane enables, kill switch honoured', () => {
    setup();
    assert.equal(freeTierEnabled(), true);
    process.env.FREE_TIER_ENABLED = 'false';
    assert.equal(freeTierEnabled(), false);
    process.env.FREE_TIER_ENABLED = '0';
    assert.equal(freeTierEnabled(), false);
    delete process.env.FREE_TIER_ENABLED;
    delete process.env.FREEAI_API_TOKEN;
    // Keyless lanes (Kilo/UncloseAI/Pollinations/AI Horde) keep
    // the tier enabled with no env key at all...
    assert.equal(freeTierEnabled(), true);
    // ...until every lane is parked.
    for (const id of ['KILO', 'UNCLOSEAI', 'POLLINATIONS', 'AIHORDE']) {
      process.env[`FREE_PROVIDER_${id}_ENABLED`] = 'false';
    }
    assert.equal(freeTierEnabled(), false);
    const refused = admitFreeTurn({ pairingId: PAIR_A, ip: '1.2.3.4' }, { nowMs: T0 });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'FREE_TIER_DISABLED');
  });

  check('no turn limit: config carries no turn/build/burst/token/awake caps', () => {
    setup();
    delete process.env.FREE_TIER_AWAKE_TAIL_MS;
    const cfg = freeTierCapsConfig() as unknown as Record<string, unknown>;
    assert.equal(cfg.concurrency, 1);
    for (const gone of ['dailyTurns', 'dailyBuilds', 'dailyTokens', 'pairingTurnsPerDay',
      'pairingBuildsPerDay', 'pairingBurstPer10Min', 'ipTurnsPerDay', 'ipBuildsPerDay',
      'ipBurstPer10Min', 'uidTurnsPerDay', 'uidBuildsPerDay', 'awakeApiMsPerDay',
      'awakeMsPerMonth']) {
      assert.equal(cfg[gone], undefined, `${gone} must be gone`);
    }
    assert.equal(cfg.awakeWorkerMsPerDay, 0.5 * 3_600_000);
  });

  check('owner/admin/own-key bypass helper', () => {
    assert.equal(shouldApplyFreeTierCaps({ enabled: true, isOwner: true, isAdmin: false, hasOwnKeys: false }), false);
    assert.equal(shouldApplyFreeTierCaps({ enabled: true, isOwner: false, isAdmin: true, hasOwnKeys: false }), false);
    assert.equal(shouldApplyFreeTierCaps({ enabled: true, isOwner: false, isAdmin: false, hasOwnKeys: true }), false);
    assert.equal(shouldApplyFreeTierCaps({ enabled: false, isOwner: false, isAdmin: false, hasOwnKeys: false }), false);
    assert.equal(shouldApplyFreeTierCaps({ enabled: true, isOwner: false, isAdmin: false, hasOwnKeys: false }), true);
    // Toggle opt-in: key holder enters free tier; owner/admin never.
    assert.equal(shouldApplyFreeTierCaps({ enabled: true, isOwner: false, isAdmin: false, hasOwnKeys: true, useFreeLanesOptIn: true }), true);
    assert.equal(shouldApplyFreeTierCaps({ enabled: true, isOwner: true, isAdmin: false, hasOwnKeys: true, useFreeLanesOptIn: true }), false);
    assert.equal(shouldApplyFreeTierCaps({ enabled: true, isOwner: false, isAdmin: true, hasOwnKeys: true, useFreeLanesOptIn: true }), false);
  });

  check('legacy cookie-less denied (never owner scope via free tier)', () => {
    setup();
    for (const pairingId of [null, undefined, '']) {
      const refused = admitFreeTurn({ pairingId, ip: '1.2.3.4' }, { nowMs: T0 });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'FREE_TIER_PAIRING_REQUIRED');
      assert.ok(refused.messageBn && refused.messageBn.length > 0);
    }
    assert.equal(freeTierUsageSnapshot({ nowMs: T0 }).turns, 0);
  });

  check('NO TURN LIMIT: pairing/IP/uid/build/burst counts never refuse', () => {
    // Even with the old cap env vars set tiny, they are ignored.
    setup({
      FREE_TIER_DAILY_TURNS: '1', FREE_TIER_DAILY_BUILDS: '1',
      FREE_TIER_PAIRING_TURNS_DAY: '1', FREE_TIER_PAIRING_BUILDS_DAY: '1',
      FREE_TIER_PAIRING_BURST_10MIN: '1', FREE_TIER_IP_TURNS_DAY: '1',
      FREE_TIER_IP_BUILDS_DAY: '1', FREE_TIER_IP_BURST_10MIN: '1',
      FREE_TIER_UID_TURNS_DAY: '1', FREE_TIER_UID_BUILDS_DAY: '1',
      FREE_TIER_DAILY_TOKENS: '1', FREE_TIER_AWAKE_HOURS_DAY: '0',
      FREE_TIER_AWAKE_HOURS_MONTH: '0',
    });
    // 150 turns same pairing/IP/uid, mixed builds, back-to-back
    // (burst would have refused at 1; global cap at 100).
    for (let i = 0; i < 150; i += 1) {
      releaseFreeSlot(
        admitOk({ pairingId: PAIR_A, ip: '1.1.1.1', uid: 'uid-1', isBuild: i % 2 === 0 }),
        { nowMs: T0 },
      );
    }
    const snap = freeTierUsageSnapshot({ nowMs: T0 });
    assert.equal(snap.turns, 150, 'metrics still count');
    assert.equal(snap.builds, 75);
    // Token spend past the old daily token cap does not close it.
    const slot = admitOk({ pairingId: PAIR_B, ip: '2.2.2.2' });
    recordFreeTurnUsage({ pairingId: PAIR_B, ip: '2.2.2.2', tokens: 10_000_000, slotId: slot }, { nowMs: T0 });
    releaseFreeSlot(admitOk({ pairingId: PAIR_C, ip: '3.3.3.3', isBuild: true }), { nowMs: T0 });
  });

  check('global concurrency 1 + per-pairing concurrency + idempotent release', () => {
    setup({ FREE_TIER_PAIRING_BURST_10MIN: '99', FREE_TIER_IP_BURST_10MIN: '99' });
    const slotA = admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' });
    assert.equal(admitFreeTurn({ pairingId: PAIR_B, ip: '2.2.2.2' }, { nowMs: T0 }).code, 'FREE_TIER_BUSY');
    assert.equal(releaseFreeSlot(slotA, { nowMs: T0 }), true);
    assert.equal(releaseFreeSlot(slotA, { nowMs: T0 }), false);
    releaseFreeSlot(admitOk({ pairingId: PAIR_B, ip: '2.2.2.2' }), { nowMs: T0 });

    setup({ FREE_TIER_CONCURRENCY: '9', FREE_TIER_PAIRING_BURST_10MIN: '99', FREE_TIER_IP_BURST_10MIN: '99' });
    const held = admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' });
    assert.equal(admitFreeTurn({ pairingId: PAIR_A, ip: '3.3.3.3' }, { nowMs: T0 }).code, 'FREE_TIER_BUSY');
    releaseFreeSlot(held, { nowMs: T0 });
  });

  check('owner turn blocks free builds, not free chat', () => {
    setup({ FREE_TIER_PAIRING_BURST_10MIN: '99', FREE_TIER_IP_BURST_10MIN: '99' });
    noteFreeTierOwnerTurnStart(T0);
    assert.equal(
      admitFreeTurn({ pairingId: PAIR_A, ip: '1.1.1.1', isBuild: true }, { nowMs: T0 }).code,
      'FREE_TIER_BUSY',
    );
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1', isBuild: false }), { nowMs: T0 });
    noteFreeTierOwnerTurnEnd(T0);
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1', isBuild: true }), { nowMs: T0 });
  });

  check('awake time is metrics only, never closes admission', () => {
    setup({ FREE_TIER_AWAKE_HOURS_DAY: '0', FREE_TIER_AWAKE_HOURS_MONTH: '0' });
    const slot = admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' });
    releaseFreeSlot(slot, { nowMs: T0 + 5_000 });
    assert.ok(freeTierUsageSnapshot({ nowMs: T0 }).awakeApiMs >= 5_000);
    releaseFreeSlot(admitOk({ pairingId: PAIR_B, ip: '2.2.2.2' }, T0 + 6_000), { nowMs: T0 + 6_000 });
  });

  check('worker awake budget gates verify, not builds', () => {
    setup({ FREE_TIER_WORKER_HOURS_DAY: '0.001' });
    assert.equal(freeTierWorkerBudgetAvailable({ nowMs: T0 }), true);
    recordFreeTurnUsage({ pairingId: PAIR_A, ip: '1.1.1.1', workerDurationMs: 5_000 }, { nowMs: T0 });
    assert.equal(freeTierWorkerBudgetAvailable({ nowMs: T0 }), false);
  });

  check('persistence across restart + hashed identities only', () => {
    const file = setup();
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '5.5.5.5', uid: 'uid-secret-ish' }), { nowMs: T0 });
    flushFreeTierPersist(); // C14-M3: persistence is coalesced/async now
    const raw = fs.readFileSync(file, 'utf-8');
    assert.ok(!raw.includes(PAIR_A), 'raw pairing id must not be stored');
    assert.ok(!raw.includes('5.5.5.5'), 'raw IP must not be stored');
    assert.ok(!raw.includes('uid-secret-ish'), 'raw uid must not be stored');
    assert.ok(raw.includes('p:'), 'hashed pairing key stored');
    // Restart simulation: counters reload (metrics), admission
    // is never refused for count.
    resetFreeTierCapsForTests();
    assert.equal(freeTierUsageSnapshot({ nowMs: T0 }).turns, 1);
    releaseFreeSlot(
      admitOk({ pairingId: PAIR_A, ip: '5.5.5.5', uid: 'uid-secret-ish' }),
      { nowMs: T0 },
    );
  });

  check('corrupt metrics file never blocks turns (M3)', () => {
    const file = setup();
    fs.writeFileSync(file, '{not json');
    resetFreeTierCapsForTests();
    const admission = admitFreeTurn({ pairingId: PAIR_A, ip: '1.1.1.1' }, { nowMs: T0 });
    assert.equal(admission.ok, true, 'metrics degrade, turn admitted');
    releaseFreeSlot(admission.slotId, { nowMs: T0 });
    // Corrupt file is never overwritten with empty state.
    assert.equal(fs.readFileSync(file, 'utf8'), '{not json');
  });

  check('slot TTL reaps leaked slots + owner count (H2)', () => {
    setup();
    admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' });
    // Same pairing 31 minutes later: leaked slot reaped, admitted.
    const later = admitFreeTurn(
      { pairingId: PAIR_A, ip: '1.1.1.1' },
      { nowMs: T0 + 31 * 60_000 },
    );
    assert.equal(later.ok, true);
    releaseFreeSlot(later.slotId, { nowMs: T0 + 31 * 60_000 });
  });

  check('identity metrics bound never refuses a new visitor', () => {
    setup({ FREE_TIER_MAX_IDENTITIES_DAY: '2' });
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' }), { nowMs: T0 });
    // New pairing+IP past the metrics storage bound: admitted.
    releaseFreeSlot(admitOk({ pairingId: PAIR_B, ip: '2.2.2.2' }), { nowMs: T0 });
    releaseFreeSlot(admitOk({ pairingId: PAIR_C, ip: '3.3.3.3' }), { nowMs: T0 });
    assert.equal(freeTierUsageSnapshot({ nowMs: T0 }).turns, 3);
  });

  check('Dhaka day key (metrics boundary only)', () => {
    assert.equal(dhakaDayKey(Date.UTC(2026, 11, 13, 17, 59)), '2026-12-13');
    assert.equal(dhakaDayKey(Date.UTC(2026, 11, 13, 18, 1)), '2026-12-14');
  });

  check('upstream 429 breaker + 401 self-disable until token rotates', () => {
    // Isolate the FreeAI lane: with other lanes up, a FreeAI
    // breaker no longer closes admission (per-lane failover).
    setup({ FREE_TIER_PAIRING_BURST_10MIN: '99', FREE_TIER_IP_BURST_10MIN: '99',
      FREE_PROVIDER_KILO_ENABLED: 'false', FREE_PROVIDER_UNCLOSEAI_ENABLED: 'false',
      FREE_PROVIDER_POLLINATIONS_ENABLED: 'false', FREE_PROVIDER_AIHORDE_ENABLED: 'false' });
    noteFreeTierUpstreamFailure({ status: 429, retryAfterSeconds: 60 }, { nowMs: T0 });
    assert.equal(admitFreeTurn({ pairingId: PAIR_A, ip: '1.1.1.1' }, { nowMs: T0 }).code, 'FREE_TIER_UPSTREAM_DOWN');
    // Breaker floor is 5 min (pass1): still down at +30 s,
    // recovered by +6 min.
    assert.equal(
      admitFreeTurn({ pairingId: PAIR_A, ip: '1.1.1.1' }, { nowMs: T0 + 30_000 }).code,
      'FREE_TIER_UPSTREAM_DOWN',
    );
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' }, T0 + 6 * 60_000), { nowMs: T0 + 6 * 60_000 });

    noteFreeTierUpstreamFailure({ status: 401 }, { nowMs: T0 + 7 * 60_000 });
    assert.equal(
      admitFreeTurn({ pairingId: PAIR_A, ip: '1.1.1.1' }, { nowMs: T0 + 60 * 60_000 }).code,
      'FREE_TIER_UPSTREAM_DOWN',
    );
    process.env.FREEAI_API_TOKEN = 'rotated-test-token';
    releaseFreeSlot(
      admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' }, T0 + 61 * 60_000),
      { nowMs: T0 + 61 * 60_000 },
    );
  });

  check('build escalation is metrics only, never refused for count', () => {
    setup({ FREE_TIER_PAIRING_BUILDS_DAY: '1' });
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1', isBuild: false }), { nowMs: T0 });
    for (let i = 0; i < 20; i += 1) {
      assert.equal(recordFreeBuildEscalation({ pairingId: PAIR_A, ip: '1.1.1.1' }, { nowMs: T0 }).ok, true);
    }
    assert.equal(freeTierUsageSnapshot({ nowMs: T0 }).turns, 1);
    assert.equal(freeTierUsageSnapshot({ nowMs: T0 }).builds, 20);
  });

  check('validate + monotonic merge never reset counters', () => {
    assert.equal(validateFreeTierUsageState({ version: 2, days: {} }), null);
    assert.equal(validateFreeTierUsageState('nope'), null);
    const a = validateFreeTierUsageState({
      version: 1,
      breakerUntilMs: 10,
      updatedAtMs: 100,
      days: { '2026-12-13': { turns: 5, builds: 1, tokens: 50, awakeApiMs: 7, awakeWorkerMs: 0, identities: { 'p:x': { turns: 5, builds: 1 } } } },
    });
    const b = validateFreeTierUsageState({
      version: 1,
      breakerUntilMs: 0,
      updatedAtMs: 200,
      days: { '2026-12-13': { turns: 2, builds: 3, tokens: 10, awakeApiMs: 0, awakeWorkerMs: 9, identities: { 'p:x': { turns: 2, builds: 3 } } } },
    });
    assert.ok(a && b);
    const merged = mergeFreeTierUsageStates(a, b);
    assert.equal(merged.days['2026-12-13'].turns, 5);
    assert.equal(merged.days['2026-12-13'].builds, 3);
    assert.equal(merged.days['2026-12-13'].identities['p:x'].turns, 5);
    assert.equal(merged.breakerUntilMs, 10);
  });

  check('visitor mint registration can never claim owner', () => {
    const registryFile = path.join(tmpDir, 'pairings.json');
    setPairingRegistryFileForTests(registryFile);
    try {
      registerPairing(PAIR_A, { claimOwnerIfNone: false });
      assert.equal(isOwnerPairing(PAIR_A), false);
      registerPairing(PAIR_B, { claimOwnerIfNone: false });
      assert.equal(isOwnerPairing(PAIR_B), false);
    } finally {
      setPairingRegistryFileForTests(null);
      resetPairingRegistryForTests();
    }
  });

  check('server.ts wiring: admission before detached turn, mint non-owner, owner bypass', () => {
    const serverTs = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf-8');
    const admitAt = serverTs.indexOf('admitFreeTurn({ pairingId, ip: req.ip, uid, isBuild })');
    const detachedAt = serverTs.indexOf('detached = startDetachedChatTurn({');
    assert.ok(admitAt > 0 && detachedAt > admitAt, 'admission must run before startDetachedChatTurn');
    assert.ok(serverTs.includes('registerPairing(pairingId, { claimOwnerIfNone: false })'));
    assert.ok(serverTs.includes("app.post('/api/auth/visitor-session'"));
    assert.ok(serverTs.includes('shouldApplyFreeTierCaps({ enabled: true, isOwner, isAdmin, hasOwnKeys, useFreeLanesOptIn, explicitFreeLanePin })'));
    assert.ok(serverTs.includes('hasAnyRouterKey('), 'usable-keys probe (signed-in no usable keys => free)');
    assert.ok(serverTs.includes('freeTier: true, freeTierSlotId: freeSlotId'));
    // Owner claim path untouched: admin-gated claim still present.
    assert.ok(serverTs.includes("claimOwnerIfNone: registryKnown && identity.role === 'admin'"));
  });

  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (failures.length > 0) {
    console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.log(`  FAIL: ${f}`);
    process.exitCode = 1;
    return;
  }
  console.log(`\nAll ${String(checks)} free-tier caps checks passed.`);
}

main();
