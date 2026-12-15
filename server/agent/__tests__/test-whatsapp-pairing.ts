// WhatsApp pairing backend (2026-12-15): honest not-connected /
// 501 without a linked-device transport, per-account session
// store + code expiry with one, both-credentials auth decision,
// phone normalisation mirroring the app, route wiring.
//
// Run: npx tsx server/agent/__tests__/test-whatsapp-pairing.ts
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';

const wa = await import('../whatsappPairing.ts');
const guards = await import('../auditPass1Guards.ts');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

await check('phone normalisation mirrors the app rules', () => {
  assert.equal(wa.normalizeWhatsAppPhone('+880 1636-410157'), '8801636410157');
  assert.equal(wa.normalizeWhatsAppPhone('008801636410157'), '8801636410157');
  assert.equal(wa.normalizeWhatsAppPhone(''), '');
  assert.equal(wa.normalizeWhatsAppPhone('01636410157'), null);
  assert.equal(wa.normalizeWhatsAppPhone('880+1636410157'), null);
  assert.equal(wa.normalizeWhatsAppPhone('++8801636410157'), null);
  assert.equal(wa.normalizeWhatsAppPhone('88016abc'), null);
  assert.equal(wa.normalizeWhatsAppPhone('12345'), null);
  assert.equal(wa.normalizeWhatsAppPhone(8801636410157), null);
  assert.equal(wa.normalizeWhatsAppPhone(undefined), null);
});

await check('no transport: status is honest not_connected, start is 501, no fake code', async () => {
  wa.resetWhatsAppPairingForTests();
  assert.equal(wa.whatsAppTransportAvailable(), false);
  const status = await wa.whatsAppPairingStatus('uid-a');
  assert.equal(status.success, true);
  assert.equal(status.state, 'not_connected');
  assert.equal(status.connected, false);
  assert.equal(status.available, false);
  assert.equal(status.pairingCode, undefined);
  // Exact blocker is machine-readable (docs/WHATSAPP_BAILEYS_SESSION.md).
  assert.equal(status.blocker, 'WHATSAPP_NO_ALWAYS_ON_HOST');
  assert.equal(status.blocker, wa.WHATSAPP_BLOCKER_NO_ALWAYS_ON_HOST);
  const start = await wa.startWhatsAppPairing('uid-a', '8801636410157');
  assert.equal(start.ok, false);
  if (!start.ok) {
    assert.equal(start.httpStatus, 501);
    assert.equal(start.code, wa.WHATSAPP_PAIRING_UNAVAILABLE_CODE);
    assert.equal(start.blocker, 'WHATSAPP_NO_ALWAYS_ON_HOST');
  }
  const after = await wa.disconnectWhatsApp('uid-a');
  assert.equal(after.state, 'not_connected');
});

await check('invalid phone is 400 before any transport work', async () => {
  const start = await wa.startWhatsAppPairing('uid-a', '01636410157');
  assert.equal(start.ok, false);
  if (!start.ok) assert.equal(start.httpStatus, 400);
});

await check('auth: both credentials, bound to the same account', () => {
  const base = {
    bearerUid: 'uid-a', pairingId: 'p1', pairingUid: 'uid-a',
    isOwnerPairing: false, isAdmin: false,
  };
  assert.deepEqual(wa.authorizeWhatsAppRequest(base), { allowed: true, uid: 'uid-a' });
  const noBearer = wa.authorizeWhatsAppRequest({ ...base, bearerUid: null });
  assert.equal(noBearer.allowed, false);
  if (!noBearer.allowed) assert.equal(noBearer.httpStatus, 401);
  const noPairing = wa.authorizeWhatsAppRequest({ ...base, pairingId: null });
  assert.equal(noPairing.allowed, false);
  if (!noPairing.allowed) assert.equal(noPairing.httpStatus, 403);
  // Pairing bound to another account: refused even with valid Bearer.
  assert.equal(wa.authorizeWhatsAppRequest({ ...base, pairingUid: 'uid-b' }).allowed, false);
  // Unbound pairing, non-owner: refused.
  assert.equal(wa.authorizeWhatsAppRequest({ ...base, pairingUid: null }).allowed, false);
  // Owner pairing + admin Bearer: allowed; owner pairing alone is not.
  assert.equal(wa.authorizeWhatsAppRequest({
    ...base, pairingUid: null, isOwnerPairing: true, isAdmin: true,
  }).allowed, true);
  assert.equal(wa.authorizeWhatsAppRequest({
    ...base, pairingUid: null, isOwnerPairing: true, isAdmin: false,
  }).allowed, false);
});

await check('with a transport: code, poll, connect, disconnect, per-account isolation', async () => {
  wa.resetWhatsAppPairingForTests();
  const sessions = new Map<string, 'awaiting' | 'connected'>();
  let disconnected = '';
  wa.setWhatsAppTransport({
    startPairing(uid) {
      sessions.set(uid, 'awaiting');
      return Promise.resolve({ pairingCode: 'ABCD-1234' });
    },
    sessionState(uid) {
      const s = sessions.get(uid);
      if (s === 'connected') return Promise.resolve({ state: 'connected' as const, phone: '8801636410157' });
      if (s === 'awaiting') return Promise.resolve({ state: 'awaiting_code' as const, pairingCode: 'ABCD-1234' });
      return Promise.resolve({ state: 'not_connected' as const });
    },
    disconnect(uid) {
      disconnected = uid;
      sessions.delete(uid);
      return Promise.resolve();
    },
  });
  assert.equal(wa.whatsAppTransportAvailable(), true);
  const t0 = 1_000_000;
  const start = await wa.startWhatsAppPairing('uid-a', '+8801636410157', t0);
  assert.equal(start.ok, true);
  if (start.ok) {
    assert.equal(start.status.state, 'awaiting_code');
    assert.equal(start.status.pairingCode, 'ABCD-1234');
    assert.equal(start.status.expiresAt, t0 + wa.WHATSAPP_PAIRING_TTL_MS);
  }
  // Another account sees nothing of uid-a's pairing.
  const other = await wa.whatsAppPairingStatus('uid-b', t0 + 1000);
  assert.equal(other.state, 'not_connected');
  assert.equal(other.available, true);
  const polling = await wa.whatsAppPairingStatus('uid-a', t0 + 1000);
  assert.equal(polling.state, 'awaiting_code');
  assert.equal(polling.pairingCode, 'ABCD-1234');
  sessions.set('uid-a', 'connected');
  const connected = await wa.whatsAppPairingStatus('uid-a', t0 + 2000);
  assert.equal(connected.state, 'connected');
  assert.equal(connected.phone, '8801636410157');
  // Start while connected reports the live session, no re-pair.
  const again = await wa.startWhatsAppPairing('uid-a', '8801999999999', t0 + 3000);
  assert.equal(again.ok, true);
  if (again.ok) assert.equal(again.status.state, 'connected');
  const gone = await wa.disconnectWhatsApp('uid-a');
  assert.equal(gone.state, 'not_connected');
  assert.equal(disconnected, 'uid-a');
  wa.resetWhatsAppPairingForTests();
});

await check('pending code expires and is never shown stale', async () => {
  wa.resetWhatsAppPairingForTests();
  wa.setWhatsAppTransport({
    startPairing() { return Promise.resolve({ pairingCode: 'WXYZ-9876' }); },
    // Transport lost the session (socket died): not_connected.
    sessionState() { return Promise.resolve({ state: 'not_connected' as const }); },
    disconnect() { return Promise.resolve(); },
  });
  const t0 = 2_000_000;
  await wa.startWhatsAppPairing('uid-a', '8801636410157', t0);
  const live = await wa.whatsAppPairingStatus('uid-a', t0 + 60_000);
  assert.equal(live.state, 'awaiting_code');
  const stale = await wa.whatsAppPairingStatus(
    'uid-a', t0 + wa.WHATSAPP_PAIRING_TTL_MS + 1,
  );
  assert.equal(stale.state, 'not_connected');
  assert.equal(stale.pairingCode, undefined);
  wa.resetWhatsAppPairingForTests();
});

await check('routes wired with the guard; whatsapp family is heavy-bucketed', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const server = fs.readFileSync(path.join(here, '..', '..', '..', 'server.ts'), 'utf8');
  for (const route of [
    "app.get('/api/whatsapp/pairing/status'",
    "app.post('/api/whatsapp/pairing/start'",
    "app.post('/api/whatsapp/pairing/disconnect'",
    "app.get('/api/whatsapp/chats'",
    "app.get('/api/whatsapp/messages'",
    "app.post('/api/whatsapp/send'",
  ]) {
    assert.ok(server.includes(route), `missing route ${route}`);
  }
  assert.match(server, /authorizeWhatsAppRequest\(/);
  assert.equal(guards.apiGuardFamily('/api/whatsapp/pairing/status', 'GET'), 'heavy');
  assert.equal(guards.apiGuardFamily('/api/whatsapp/send', 'POST'), 'heavy');
});

console.log(`\n${String(passed)} checks passed`);
