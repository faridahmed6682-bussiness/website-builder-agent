import assert from 'node:assert';
import { createPairingCode, redeemPairingCode, _resetPairingCodeForTest } from '../pairingCode.ts';
_resetPairingCodeForTest();
const { code } = createPairingCode(1000);
assert.match(code, /^\d{6}$/);
assert.equal(redeemPairingCode('000000' === code ? '000001' : '000000', 1000), false);
assert.equal(redeemPairingCode(code, 1000), true);
assert.equal(redeemPairingCode(code, 1000), false); // single use
const c2 = createPairingCode(1000).code;
assert.equal(redeemPairingCode(c2, 1000 + 601_000), false); // expired
console.log('pairing code ok');
