// Live bug 2026-12-14 01:59 +06: the signed-in owner sent "Hi" in his
// own existing chat and got "This chat belongs to another browser."
// repeatedly. Root cause: chat ownership was pairing-cookie-only. A
// changed/absent pairing (cookie lost, re-sign-in minting a fresh
// pairing, or the new free-tier visitor mint rotating a cookie-less
// browser into a non-owner pairing) orphaned every existing chat,
// even though the caller was signed in as the same account.
//
// Fix contract pinned here:
//  1. A session binds the verified Firebase uid of its owner; the
//     same uid on a NEW pairing recovers (adopts) the session.
//  2. A pre-binding session recovers when the recorded owner's
//     identity slot (old pairing, or the legacy slot) holds the same
//     uid — proof the chat is the caller's own.
//  3. A verified admin recovers legacy-pool (owner) chats from any
//     pairing, but NOT another user's pairing-owned chat.
//  4. A genuinely foreign pairing/uid is still denied; adoption
//     never happens without one of the proofs above.
//  5. The visitor mint never rotates a presented pairing that owns
//     sessions or holds a stored identity (registry record lost),
//     and the chat route recovers before minting a visitor pairing
//     over an existing chat. Truly-foreign refusals carry a Bengali
//     message with a new-chat path.
//
// Run: npx tsx server/agent/__tests__/test-chat-ownership-uid-recovery.ts

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-chat-uid-recovery-'));
process.chdir(TMP_DIR);
fs.mkdirSync(path.join(TMP_DIR, 'data', 'chats'), { recursive: true });

const {
  claimSession,
  ensureSessionAccess,
  getSessionOwner,
  getSessionOwnerUid,
  bindSessionUid,
  canAdoptSessionForUid,
  adoptSessionForUid,
  setSessionOwnersFileForTests,
  resetSessionOwnershipForTests,
} = await import('../sessionOwnership.ts');
const { validateSessionOwners } = await import('../durableRegistries.ts');

setSessionOwnersFileForTests(path.join(TMP_DIR, 'data', 'session-owners.json'));

const OLD_PAIRING = 'aa'.repeat(16);
const NEW_PAIRING = 'bb'.repeat(16);
const FOREIGN_PAIRING = 'cc'.repeat(16);
const OWNER_UID = 'uid-owner-1';
const FOREIGN_UID = 'uid-foreign-2';

let checks = 0;
const failures: string[] = [];
function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
    console.log(`  ok: ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

// --- 1. uid binding + same-uid recovery on a new pairing -------------
check('signed-in owner on a new pairing recovers his uid-bound chat', () => {
  assert.equal(ensureSessionAccess('session_uid_bound', OLD_PAIRING), true);
  assert.equal(bindSessionUid('session_uid_bound', OLD_PAIRING, OWNER_UID), true);
  assert.equal(getSessionOwnerUid('session_uid_bound'), OWNER_UID);
  // The bug: pairing changed -> blocked. Recovery decision must pass.
  assert.equal(ensureSessionAccess('session_uid_bound', NEW_PAIRING), false);
  assert.equal(canAdoptSessionForUid({
    recordedOwner: getSessionOwner('session_uid_bound'),
    recordedUid: getSessionOwnerUid('session_uid_bound'),
    callerUid: OWNER_UID,
    isAdmin: false,
    ownerSlotUid: null,
  }), true);
  assert.equal(adoptSessionForUid('session_uid_bound', NEW_PAIRING, { callerUid: OWNER_UID, isAdmin: false, ownerSlotUid: null }), true);
  assert.equal(ensureSessionAccess('session_uid_bound', NEW_PAIRING), true);
  assert.equal(getSessionOwnerUid('session_uid_bound'), OWNER_UID);
});

check('uid binding survives a registry reload (file round-trip)', () => {
  resetSessionOwnershipForTests();
  assert.equal(getSessionOwnerUid('session_uid_bound'), OWNER_UID);
  assert.equal(ensureSessionAccess('session_uid_bound', NEW_PAIRING), true);
});

check('cloud validator keeps the uid binding', () => {
  const validated = validateSessionOwners({
    session_x: { owner: OLD_PAIRING, createdAt: 1, uid: OWNER_UID },
    session_y: { owner: 'legacy', createdAt: 2 },
  });
  assert.ok(validated);
  assert.equal(validated.session_x.uid, OWNER_UID);
  assert.equal(validated.session_y.uid, undefined);
});

check('a foreign uid cannot bind over or adopt a uid-bound chat', () => {
  assert.equal(bindSessionUid('session_uid_bound', NEW_PAIRING, FOREIGN_UID), false);
  assert.equal(getSessionOwnerUid('session_uid_bound'), OWNER_UID);
  assert.equal(canAdoptSessionForUid({
    recordedOwner: getSessionOwner('session_uid_bound'),
    recordedUid: getSessionOwnerUid('session_uid_bound'),
    callerUid: FOREIGN_UID,
    isAdmin: false,
    ownerSlotUid: FOREIGN_UID,
  }), false);
  assert.equal(ensureSessionAccess('session_uid_bound', FOREIGN_PAIRING), false);
  assert.equal(adoptSessionForUid('session_uid_bound', FOREIGN_PAIRING, { callerUid: FOREIGN_UID, isAdmin: false, ownerSlotUid: FOREIGN_UID }), false);
  assert.equal(ensureSessionAccess('session_uid_bound', FOREIGN_PAIRING), false);
});

// --- 2. pre-binding chats: owner-slot identity is the proof ----------
check('old-pairing chat recovers when that pairing slot holds the same uid', () => {
  assert.equal(claimSession('session_old_pairing', OLD_PAIRING), true);
  assert.equal(getSessionOwnerUid('session_old_pairing'), null);
  assert.equal(canAdoptSessionForUid({
    recordedOwner: OLD_PAIRING,
    recordedUid: null,
    callerUid: OWNER_UID,
    isAdmin: false,
    ownerSlotUid: OWNER_UID,
  }), true);
  // A different account signed in on the new pairing: no proof, denied.
  assert.equal(canAdoptSessionForUid({
    recordedOwner: OLD_PAIRING,
    recordedUid: null,
    callerUid: FOREIGN_UID,
    isAdmin: false,
    ownerSlotUid: OWNER_UID,
  }), false);
  assert.equal(adoptSessionForUid('session_old_pairing', NEW_PAIRING, { callerUid: OWNER_UID, isAdmin: false, ownerSlotUid: OWNER_UID }), true);
  assert.equal(ensureSessionAccess('session_old_pairing', NEW_PAIRING), true);
});

check('legacy chat recovers when the legacy identity slot holds the same uid', () => {
  // Stored data, no record -> legacy-owned (pre-ownership chat).
  fs.writeFileSync(path.join(TMP_DIR, 'data', 'chats', 'session_legacy.json'), '{"messages":[]}', 'utf-8');
  assert.equal(getSessionOwner('session_legacy'), 'legacy');
  assert.equal(ensureSessionAccess('session_legacy', NEW_PAIRING), false);
  assert.equal(canAdoptSessionForUid({
    recordedOwner: 'legacy',
    recordedUid: null,
    callerUid: OWNER_UID,
    isAdmin: false,
    ownerSlotUid: OWNER_UID,
  }), true);
  assert.equal(adoptSessionForUid('session_legacy', NEW_PAIRING, { callerUid: OWNER_UID, isAdmin: false, ownerSlotUid: OWNER_UID }), true);
  assert.equal(ensureSessionAccess('session_legacy', NEW_PAIRING), true);
});

// --- 3. verified admin vs legacy pool / foreign chats -----------------
check('verified admin recovers a legacy-pool chat from any pairing', () => {
  fs.writeFileSync(path.join(TMP_DIR, 'data', 'chats', 'session_admin_legacy.json'), '{"messages":[]}', 'utf-8');
  assert.equal(canAdoptSessionForUid({
    recordedOwner: 'legacy',
    recordedUid: null,
    callerUid: OWNER_UID,
    isAdmin: true,
    ownerSlotUid: null,
  }), true);
});

check('verified admin does NOT take another user pairing-owned chat', () => {
  assert.equal(claimSession('session_foreign_user', FOREIGN_PAIRING), true);
  assert.equal(bindSessionUid('session_foreign_user', FOREIGN_PAIRING, FOREIGN_UID), true);
  assert.equal(canAdoptSessionForUid({
    recordedOwner: FOREIGN_PAIRING,
    recordedUid: FOREIGN_UID,
    callerUid: OWNER_UID,
    isAdmin: true,
    ownerSlotUid: FOREIGN_UID,
  }), false);
  assert.equal(ensureSessionAccess('session_foreign_user', NEW_PAIRING), false);
});

check('legacy-pool chat binds only a verified admin uid', () => {
  fs.writeFileSync(path.join(TMP_DIR, 'data', 'chats', 'session_bind_guard.json'), '{"messages":[]}', 'utf-8');
  assert.equal(bindSessionUid('session_bind_guard', 'legacy', FOREIGN_UID), false);
  assert.equal(getSessionOwnerUid('session_bind_guard'), null);
  assert.equal(bindSessionUid('session_bind_guard', 'legacy', OWNER_UID, { isAdmin: true }), true);
  assert.equal(getSessionOwnerUid('session_bind_guard'), OWNER_UID);
});

check('no uid, no adoption (cookie-only foreign pairing stays denied)', () => {
  assert.equal(canAdoptSessionForUid({
    recordedOwner: FOREIGN_PAIRING,
    recordedUid: FOREIGN_UID,
    callerUid: null,
    isAdmin: false,
    ownerSlotUid: FOREIGN_UID,
  }), false);
  assert.equal(canAdoptSessionForUid({
    recordedOwner: 'legacy',
    recordedUid: null,
    callerUid: null,
    isAdmin: true,
    ownerSlotUid: null,
  }), false);
});

// --- 4. server.ts wiring (source level, same pattern as r1 tests) -----
const serverTs = fs.readFileSync(new URL('../../../server.ts', import.meta.url), 'utf-8');

check('chat route recovers via verified uid before refusing', () => {
  assert.ok(serverTs.includes('canAdoptSessionForUid('), 'chat access must consult the uid-recovery decision');
  assert.ok(serverTs.includes('adoptSessionForUid('), 'recovery must adopt the session to the caller pairing');
  assert.ok(serverTs.includes('bindSessionUid('), 'a passing signed-in turn must bind its uid for future recovery');
});

check('visitor mint never rotates a pairing that owns sessions / holds identity', () => {
  const mintAt = serverTs.indexOf('async function mintVisitorPairing');
  assert.ok(mintAt > 0);
  const mintBody = serverTs.slice(mintAt, mintAt + 2600);
  assert.ok(mintBody.includes('listSessionOwnerKeys()'), 'mint must check session ownership before rotating');
  assert.ok(mintBody.includes('getGoogleIdentity(presentedId)'), 'mint must check stored identity before rotating');
});

check('truly-foreign chat refusal is Bengali with a new-chat path', () => {
  assert.ok(serverTs.includes('CHAT_FOREIGN_BROWSER'), 'refusal carries a stable code');
  assert.ok(serverTs.includes('নতুন চ্যাট'), 'refusal tells the user in Bengali to start a new chat');
});

check('turn-status client sends the signed-in token for recovery', () => {
  const geminiTs = fs.readFileSync(new URL('../../../src/lib/gemini.ts', import.meta.url), 'utf-8');
  const detailedAt = geminiTs.indexOf('export async function fetchTurnStatusDetailed');
  assert.ok(detailedAt > 0);
  const body = geminiTs.slice(detailedAt, detailedAt + 1400);
  assert.ok(body.includes('getFreshGoogleIdToken'), 'turn status must carry the bearer token');
  assert.ok(body.includes('Authorization'), 'turn status must send Authorization');
});

fs.rmSync(TMP_DIR, { recursive: true, force: true });
if (failures.length > 0) {
  console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.log(`  FAIL: ${f}`);
  process.exitCode = 1;
} else {
  console.log(`\nAll ${String(checks)} chat-ownership uid-recovery checks passed.`);
}
