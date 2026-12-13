// FreeAI keyless free tier caps (S3 / R04) — admission matrix,
// persistence across restart, owner bypass, legacy denial,
// concurrency, burst, awake/token budgets, upstream breaker.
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

  check('half-rollout defaults (R04)', () => {
    setup();
    delete process.env.FREE_TIER_AWAKE_TAIL_MS;
    const cfg = freeTierCapsConfig();
    assert.equal(cfg.concurrency, 1);
    assert.equal(cfg.dailyTurns, 100);
    assert.equal(cfg.dailyBuilds, 20);
    assert.equal(cfg.dailyTokens, 2_000_000);
    assert.equal(cfg.pairingTurnsPerDay, 20);
    assert.equal(cfg.pairingBuildsPerDay, 3);
    assert.equal(cfg.pairingBurstPer10Min, 4);
    assert.equal(cfg.ipTurnsPerDay, 60);
    assert.equal(cfg.ipBuildsPerDay, 8);
    assert.equal(cfg.ipBurstPer10Min, 12);
    assert.equal(cfg.uidTurnsPerDay, 30);
    assert.equal(cfg.uidBuildsPerDay, 5);
    assert.equal(cfg.awakeApiMsPerDay, 2 * 3_600_000);
    assert.equal(cfg.awakeWorkerMsPerDay, 0.5 * 3_600_000);
  });

  check('owner/admin/own-key bypass helper', () => {
    assert.equal(shouldApplyFreeTierCaps({ enabled: true, isOwner: true, isAdmin: false, hasOwnKeys: false }), false);
    assert.equal(shouldApplyFreeTierCaps({ enabled: true, isOwner: false, isAdmin: true, hasOwnKeys: false }), false);
    assert.equal(shouldApplyFreeTierCaps({ enabled: true, isOwner: false, isAdmin: false, hasOwnKeys: true }), false);
    assert.equal(shouldApplyFreeTierCaps({ enabled: false, isOwner: false, isAdmin: false, hasOwnKeys: false }), false);
    assert.equal(shouldApplyFreeTierCaps({ enabled: true, isOwner: false, isAdmin: false, hasOwnKeys: false }), true);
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

  check('per-pairing daily cap + Bengali reset/upsell message', () => {
    setup({ FREE_TIER_PAIRING_TURNS_DAY: '2', FREE_TIER_PAIRING_BURST_10MIN: '99', FREE_TIER_CONCURRENCY: '9' });
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' }), { nowMs: T0 });
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' }), { nowMs: T0 });
    const refused = admitFreeTurn({ pairingId: PAIR_A, ip: '1.1.1.1' }, { nowMs: T0 });
    assert.equal(refused.code, 'FREE_TIER_DAILY_CAP');
    assert.match(refused.messageBn ?? '', /রাত ১২টা/);
    assert.match(refused.messageBn ?? '', /API key/);
    assert.ok((refused.retryAfterSeconds ?? 0) > 0);
    // Refusal consumed no budget; another pairing still admitted.
    assert.equal(freeTierUsageSnapshot({ nowMs: T0 }).turns, 2);
    releaseFreeSlot(admitOk({ pairingId: PAIR_B, ip: '2.2.2.2' }), { nowMs: T0 });
  });

  check('build cap separate from chat', () => {
    setup({ FREE_TIER_PAIRING_BUILDS_DAY: '1', FREE_TIER_PAIRING_BURST_10MIN: '99', FREE_TIER_CONCURRENCY: '9' });
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1', isBuild: true }), { nowMs: T0 });
    const refused = admitFreeTurn({ pairingId: PAIR_A, ip: '1.1.1.1', isBuild: true }, { nowMs: T0 });
    assert.equal(refused.code, 'FREE_TIER_BUILD_CAP');
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1', isBuild: false }), { nowMs: T0 });
  });

  check('per-IP cap bounds pairing-minting (CGNAT bucket)', () => {
    setup({ FREE_TIER_IP_TURNS_DAY: '2', FREE_TIER_IP_BURST_10MIN: '99', FREE_TIER_PAIRING_BURST_10MIN: '99', FREE_TIER_CONCURRENCY: '9' });
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '9.9.9.9' }), { nowMs: T0 });
    releaseFreeSlot(admitOk({ pairingId: PAIR_B, ip: '9.9.9.9' }), { nowMs: T0 });
    assert.equal(admitFreeTurn({ pairingId: PAIR_C, ip: '9.9.9.9' }, { nowMs: T0 }).code, 'FREE_TIER_DAILY_CAP');
    releaseFreeSlot(admitOk({ pairingId: PAIR_C, ip: '8.8.8.8' }), { nowMs: T0 });
  });

  check('signed-in uid bucket applies across pairings', () => {
    setup({ FREE_TIER_UID_TURNS_DAY: '1', FREE_TIER_PAIRING_BURST_10MIN: '99', FREE_TIER_IP_BURST_10MIN: '99', FREE_TIER_CONCURRENCY: '9' });
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1', uid: 'uid-1' }), { nowMs: T0 });
    assert.equal(
      admitFreeTurn({ pairingId: PAIR_B, ip: '2.2.2.2', uid: 'uid-1' }, { nowMs: T0 }).code,
      'FREE_TIER_DAILY_CAP',
    );
    releaseFreeSlot(admitOk({ pairingId: PAIR_B, ip: '2.2.2.2', uid: 'uid-2' }), { nowMs: T0 });
  });

  check('burst 4/10min shape: refused in window, allowed after', () => {
    setup({ FREE_TIER_PAIRING_BURST_10MIN: '2', FREE_TIER_IP_BURST_10MIN: '99', FREE_TIER_CONCURRENCY: '9' });
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' }), { nowMs: T0 });
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' }), { nowMs: T0 });
    const refused = admitFreeTurn({ pairingId: PAIR_A, ip: '1.1.1.1' }, { nowMs: T0 });
    assert.equal(refused.code, 'FREE_TIER_BUSY');
    assert.ok((refused.retryAfterSeconds ?? 0) > 0);
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' }, T0 + 11 * 60_000), { nowMs: T0 + 11 * 60_000 });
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

  check('global turns/builds/tokens caps close the day', () => {
    setup({ FREE_TIER_DAILY_TURNS: '2', FREE_TIER_PAIRING_BURST_10MIN: '99', FREE_TIER_IP_BURST_10MIN: '99', FREE_TIER_CONCURRENCY: '9' });
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' }), { nowMs: T0 });
    releaseFreeSlot(admitOk({ pairingId: PAIR_B, ip: '2.2.2.2' }), { nowMs: T0 });
    assert.equal(admitFreeTurn({ pairingId: PAIR_C, ip: '3.3.3.3' }, { nowMs: T0 }).code, 'FREE_TIER_CLOSED_TODAY');

    setup({ FREE_TIER_DAILY_TOKENS: '100', FREE_TIER_PAIRING_BURST_10MIN: '99', FREE_TIER_IP_BURST_10MIN: '99' });
    const slot = admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' });
    recordFreeTurnUsage({ pairingId: PAIR_A, ip: '1.1.1.1', tokens: 150, slotId: slot }, { nowMs: T0 });
    assert.equal(freeTierUsageSnapshot({ nowMs: T0 }).tokens, 150);
    assert.equal(freeTierUsageSnapshot({ nowMs: T0 }).activeFreeTurns, 0);
    assert.equal(admitFreeTurn({ pairingId: PAIR_B, ip: '2.2.2.2' }, { nowMs: T0 }).code, 'FREE_TIER_CLOSED_TODAY');
  });

  check('awake budget: segment charged on release, then closed', () => {
    setup({
      FREE_TIER_AWAKE_HOURS_DAY: '0.001', // 3.6 s
      FREE_TIER_PAIRING_BURST_10MIN: '99',
      FREE_TIER_IP_BURST_10MIN: '99',
    });
    const slot = admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' });
    releaseFreeSlot(slot, { nowMs: T0 + 5_000 });
    assert.ok(freeTierUsageSnapshot({ nowMs: T0 }).awakeApiMs >= 5_000);
    assert.equal(
      admitFreeTurn({ pairingId: PAIR_B, ip: '2.2.2.2' }, { nowMs: T0 + 6_000 }).code,
      'FREE_TIER_CLOSED_TODAY',
    );
  });

  check('worker awake budget gates verify, not builds', () => {
    setup({ FREE_TIER_WORKER_HOURS_DAY: '0.001' });
    assert.equal(freeTierWorkerBudgetAvailable({ nowMs: T0 }), true);
    recordFreeTurnUsage({ pairingId: PAIR_A, ip: '1.1.1.1', workerDurationMs: 5_000 }, { nowMs: T0 });
    assert.equal(freeTierWorkerBudgetAvailable({ nowMs: T0 }), false);
  });

  check('persistence across restart + hashed identities only', () => {
    const file = setup({
      FREE_TIER_PAIRING_TURNS_DAY: '1',
      FREE_TIER_PAIRING_BURST_10MIN: '99',
      FREE_TIER_IP_BURST_10MIN: '99',
    });
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '5.5.5.5', uid: 'uid-secret-ish' }), { nowMs: T0 });
    const raw = fs.readFileSync(file, 'utf-8');
    assert.ok(!raw.includes(PAIR_A), 'raw pairing id must not be stored');
    assert.ok(!raw.includes('5.5.5.5'), 'raw IP must not be stored');
    assert.ok(!raw.includes('uid-secret-ish'), 'raw uid must not be stored');
    assert.ok(raw.includes('p:'), 'hashed pairing key stored');
    // Restart simulation: drop in-memory state, reload from file.
    resetFreeTierCapsForTests();
    assert.equal(
      admitFreeTurn({ pairingId: PAIR_A, ip: '5.5.5.5', uid: 'uid-secret-ish' }, { nowMs: T0 }).code,
      'FREE_TIER_DAILY_CAP',
    );
    assert.equal(freeTierUsageSnapshot({ nowMs: T0 }).turns, 1);
  });

  check('corrupt usage file fails closed, never resets budgets', () => {
    const file = setup();
    fs.writeFileSync(file, '{not json');
    resetFreeTierCapsForTests();
    assert.equal(
      admitFreeTurn({ pairingId: PAIR_A, ip: '1.1.1.1' }, { nowMs: T0 }).code,
      'FREE_TIER_CLOSED_TODAY',
    );
  });

  check('identity cap fails closed for new identities only', () => {
    setup({
      FREE_TIER_MAX_IDENTITIES_DAY: '2', // one pairing + one IP
      FREE_TIER_PAIRING_BURST_10MIN: '99',
      FREE_TIER_IP_BURST_10MIN: '99',
      FREE_TIER_CONCURRENCY: '9',
    });
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' }), { nowMs: T0 });
    assert.equal(
      admitFreeTurn({ pairingId: PAIR_B, ip: '2.2.2.2' }, { nowMs: T0 }).code,
      'FREE_TIER_CLOSED_TODAY',
    );
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' }), { nowMs: T0 });
  });

  check('Dhaka midnight reset', () => {
    assert.equal(dhakaDayKey(Date.UTC(2026, 11, 13, 17, 59)), '2026-12-13');
    assert.equal(dhakaDayKey(Date.UTC(2026, 11, 13, 18, 1)), '2026-12-14');
    setup({ FREE_TIER_PAIRING_TURNS_DAY: '1', FREE_TIER_PAIRING_BURST_10MIN: '99', FREE_TIER_IP_BURST_10MIN: '99' });
    const before = Date.UTC(2026, 11, 13, 17, 59);
    const after = Date.UTC(2026, 11, 13, 18, 1);
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' }, before), { nowMs: before });
    assert.equal(admitFreeTurn({ pairingId: PAIR_A, ip: '1.1.1.1' }, { nowMs: before }).code, 'FREE_TIER_DAILY_CAP');
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1' }, after), { nowMs: after });
  });

  check('upstream 429 breaker + 401 self-disable until token rotates', () => {
    // Isolate the FreeAI lane: with other lanes up, a FreeAI
    // breaker no longer closes admission (per-lane failover).
    setup({ FREE_TIER_PAIRING_BURST_10MIN: '99', FREE_TIER_IP_BURST_10MIN: '99',
      FREE_PROVIDER_KILO_ENABLED: 'false', FREE_PROVIDER_UNCLOSEAI_ENABLED: 'false',
      FREE_PROVIDER_POLLINATIONS_ENABLED: 'false', FREE_PROVIDER_AIHORDE_ENABLED: 'false' });
    noteFreeTierUpstreamFailure({ status: 429, retryAfterSeconds: 60 }, { nowMs: T0 });
    assert.equal(admitFreeTurn({ pairingId: PAIR_A, ip: '1.1.1.1' }, { nowMs: T0 }).code, 'FREE_TIER_UPSTREAM_DOWN');
    // Breaker floor is 5 min even when Retry-After says 60 s.
    assert.equal(
      admitFreeTurn({ pairingId: PAIR_A, ip: '1.1.1.1' }, { nowMs: T0 + 2 * 60_000 }).code,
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

  check('build escalation counts against build budget', () => {
    setup({ FREE_TIER_PAIRING_BUILDS_DAY: '1', FREE_TIER_PAIRING_BURST_10MIN: '99', FREE_TIER_IP_BURST_10MIN: '99' });
    releaseFreeSlot(admitOk({ pairingId: PAIR_A, ip: '1.1.1.1', isBuild: false }), { nowMs: T0 });
    assert.equal(recordFreeBuildEscalation({ pairingId: PAIR_A, ip: '1.1.1.1' }, { nowMs: T0 }).ok, true);
    assert.equal(
      recordFreeBuildEscalation({ pairingId: PAIR_A, ip: '1.1.1.1' }, { nowMs: T0 }).code,
      'FREE_TIER_BUILD_CAP',
    );
    assert.equal(freeTierUsageSnapshot({ nowMs: T0 }).turns, 1);
    assert.equal(freeTierUsageSnapshot({ nowMs: T0 }).builds, 1);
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
    assert.ok(serverTs.includes('shouldApplyFreeTierCaps({ enabled: true, isOwner, isAdmin, hasOwnKeys })'));
    assert.ok(serverTs.includes('hasAnyConfiguredRouterKey({'));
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
