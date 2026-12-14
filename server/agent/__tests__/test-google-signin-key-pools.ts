// Firebase Auth sign-in × key pools integration tests — account-scoped
// selection, cross-account merge protection, visibility, restore gate.
//
// Run: npx tsx server/agent/__tests__/test-google-signin-key-pools.ts
// Exit 0 on pass, non-zero on failure.
//
// Pins:
//   - mergeSecretsSave: a signed-in save stamps the caller's uid and
//     claims only that pairing's unstamped keys; modifying another
//     account's stamped key (or a signed-out caller touching a stamped
//     key) returns null (→ 403 at the route); other pairings' keys are
//     never wiped by a save.
//   - isRouterKeyVisibleTo: a googleSub-stamped key is visible only to
//     that uid (never signed-out, never another account); env keys stay
//     visible to everyone; the pairing rule is unchanged for unstamped
//     keys.
//   - canRestoreServerKeys: true only with a verified uid.

import assert from 'node:assert';

// Fake Firebase uids (test fixtures only — not real account ids).
const UID_A = 'firebase-uid-aaa-00000000000000000001';
const UID_B = 'firebase-uid-bbb-00000000000000000002';

const { mergeSecretsSave } = await import('../apiOrchestrator.ts');
import type { KeyConfig } from '../apiOrchestrator.ts';
const { isRouterKeyVisibleTo } = await import('../../router/keys.ts');
const { canRestoreServerKeys } = await import('../userKeyPools.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function key(id: string, addedBy: string | null, googleSub?: string | null): KeyConfig {
  return {
    id,
    provider: 'gemini',
    name: `key-${id}`,
    apiKey: `AIzaSyA-${id}-1234567890`,
    model: 'gemini-3.8-flash',
    isActive: true,
    rpmLimit: 15,
    ...(addedBy !== null ? { addedBy } : {}),
    ...(googleSub ? { googleSub } : {}),
  };
}

async function main(): Promise<void> {
  await check('merge: signed-in save stamps the caller uid', () => {
    const merged = mergeSecretsSave([], [key('k1', null)], 'legacy', UID_A);
    assert.ok(merged !== null);
    assert.equal(merged?.[0].googleSub, UID_A);
    assert.equal(merged?.[0].addedBy, 'legacy');
  });

  await check('merge: cross-account modify returns null (403 at the route)', () => {
    const current = [key('k1', 'legacy', UID_A)];
    const posted = [key('k1', 'legacy', UID_A)];
    assert.equal(mergeSecretsSave(current, posted, 'legacy', UID_B), null);
  });

  await check('merge: signed-out caller cannot touch a stamped key', () => {
    const current = [key('k1', 'legacy', UID_A)];
    assert.equal(mergeSecretsSave(current, [key('k1', 'legacy', UID_A)], 'legacy', null), null);
  });

  await check('merge: a save never wipes another account\'s keys', () => {
    const current = [key('k1', 'legacy', UID_A), key('k2', 'legacy', UID_B)];
    const merged = mergeSecretsSave(current, [key('k1', 'legacy', UID_A)], 'legacy', UID_A);
    assert.ok(merged !== null);
    assert.equal(merged?.length, 2);
    assert.ok(merged?.some((k) => k.id === 'k2'));
  });

  await check('merge: same-account modify is allowed', () => {
    const current = [key('k1', 'legacy', UID_A)];
    const merged = mergeSecretsSave(current, [key('k1', 'legacy', UID_A)], 'legacy', UID_A);
    assert.ok(merged !== null);
    assert.equal(merged?.length, 1);
  });

  await check('visibility: googleSub-stamped key visible only to that uid', () => {
    const entry = { id: 'pool-gemini-key-abc', source: 'pool' as const, googleSub: UID_A };
    assert.equal(isRouterKeyVisibleTo(entry, 'legacy', UID_A), true);
    assert.equal(isRouterKeyVisibleTo(entry, 'legacy', UID_B), false);
    assert.equal(isRouterKeyVisibleTo(entry, 'legacy', null), false);
    assert.equal(isRouterKeyVisibleTo(entry, 'legacy', undefined), false);
  });

  await check('visibility: env keys owner-only (pass1 A02-H1)', () => {
    assert.equal(isRouterKeyVisibleTo({ id: 'env-gemini-0', source: 'env' }, 'legacy', null), false);
    assert.equal(isRouterKeyVisibleTo({ id: 'env-gemini-0', source: 'env' }, 'some-pairing', UID_B), false);
  });

  await check('visibility: unstamped keys keep the pairing rule', () => {
    assert.equal(isRouterKeyVisibleTo({ id: 'k1', source: 'secrets', addedBy: 'pairing-a' }, 'pairing-a', UID_A), true);
    assert.equal(isRouterKeyVisibleTo({ id: 'k1', source: 'secrets', addedBy: 'pairing-a' }, 'pairing-b', UID_A), false);
    assert.equal(isRouterKeyVisibleTo({ id: 'k1', source: 'secrets', addedBy: null }, 'legacy', UID_A), false); // B02-H1 bare legacy owns nothing
  });

  await check('restore gating: canRestoreServerKeys needs a verified uid', () => {
    assert.equal(canRestoreServerKeys(UID_A), true);
    assert.equal(canRestoreServerKeys(null), false);
    assert.equal(canRestoreServerKeys(undefined), false);
    assert.equal(canRestoreServerKeys(''), false);
  });

  if (failures.length > 0) {
    console.error(`\ntest-google-signin-key-pools: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-google-signin-key-pools: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
