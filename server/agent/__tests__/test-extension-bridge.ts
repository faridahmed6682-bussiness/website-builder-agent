import assert from 'node:assert';
import { isExtensionOrigin, isCrossSiteMutation, isExtensionBridgePath } from '../auditPass1Guards.ts';
import { resolvePairingId } from '../../auth.ts';

assert.equal(isExtensionOrigin('chrome-extension://abcdefgh12345678'), true);
assert.equal(isExtensionOrigin('moz-extension://a1b2c3d4-e5f6-7890'), true);
assert.equal(isExtensionOrigin('https://evil.example'), false);
assert.equal(isExtensionOrigin('chrome-extension://'), false);
assert.equal(isExtensionOrigin('chrome-extension://a/b'), false);
assert.equal(isExtensionOrigin(null), false);

// Extension origin lifts cross-site fence even with Sec-Fetch-Site
assert.equal(isCrossSiteMutation(
  { origin: 'chrome-extension://abcdefgh12345678', 'sec-fetch-site': 'cross-site' },
  'example.onrender.com', [], '/api/gemini/chat'), false);
assert.equal(isCrossSiteMutation(
  { origin: 'chrome-extension://abcdefgh12345678', 'sec-fetch-site': 'cross-site' },
  'example.onrender.com', [], '/api/secrets'), true);
assert.equal(isExtensionBridgePath('/api/free/chat/completions'), true);
assert.equal(isExtensionBridgePath('/api/tools/bash'), false);
assert.equal(isCrossSiteMutation(
  { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
  'example.onrender.com', []), true);

const id = 'a'.repeat(32);
assert.equal(resolvePairingId({ headers: { authorization: `Bearer ext_${id}` } }), id);
assert.equal(resolvePairingId({ headers: { authorization: 'Bearer short' } }), null);
assert.equal(resolvePairingId({ headers: { authorization: `Bearer ${id}` } }), null);
assert.equal(resolvePairingId({ headers: { 'x-nexus-pairing': id } }), id);
console.log('extension bridge ok');
