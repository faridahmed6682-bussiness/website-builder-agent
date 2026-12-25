import assert from 'node:assert';
import { createPairingCode, redeemPairingCode, redeemPairingCodeScoped, _resetPairingCodeForTest } from '../pairingCode.ts';
_resetPairingCodeForTest();
const { code } = createPairingCode(1000);
assert.match(code, /^\d{6}$/);
assert.equal(redeemPairingCode('000000' === code ? '000001' : '000000', 1000), false);
assert.equal(redeemPairingCode(code, 1000), true);
assert.equal(redeemPairingCode(code, 1000), false); // single use
const c2 = createPairingCode(1000).code;
assert.equal(redeemPairingCode(c2, 1000 + 601_000), false); // expired
const ext = createPairingCode(1000, 'extension');
assert.equal(ext.scope, 'extension');
assert.equal(redeemPairingCodeScoped(ext.code, 1000), 'extension');
const own = createPairingCode(1000);
assert.equal(redeemPairingCodeScoped(own.code, 1000), 'owner');
console.log('pairing code ok');
