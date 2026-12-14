// Keyless FreeAI free tier — client UI logic tests (slice S4).
//
// Run: npx tsx src/lib/__tests__/test-free-tier.ts
// Exit 0 on pass, non-zero on failure.
//
// Pins src/lib/freeTier.ts:
//   - status parsing: flat + nested shapes, explicit-boolean-only
//     availability (unknown stays unknown), junk numbers dropped
//   - fetchFreeTierStatus degrades to null on 404/offline/non-JSON
//     (the endpoint does not exist yet — UI must not break)
//   - banner visibility: keyless visitor yes; admin/owner, key
//     holder, still-loading, server-closed all no
//   - Bengali copy: numbers only when the server provided them
//   - cap-hit messages: server messageBn wins, local Bengali
//     fallback per code, no raw status codes / upstream names
//   - error-field parsing for the 429/SSE refusal shapes
// Plus source pins that App/gemini actually wire the cap path
// (friendly assistant reply, not the rate-limit cooldown).

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FREE_TIER_CODES,
  fetchFreeTierStatus,
  freeTierBannerCopy,
  freeTierCapMessage,
  isFreeTierCapError,
  isFreeTierCode,
  parseFreeTierErrorFields,
  parseFreeTierStatus,
  shouldShowFreeTierBanner,
} from '../freeTier.ts';

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}
async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

// ---- status parsing -------------------------------------------------

check('flat status shape parses', () => {
  assert.deepStrictEqual(
    // Pass1 F9: limit fields parse through for display copy.
    parseFreeTierStatus({ freeTierAvailable: true, dailyLimit: 20, remainingToday: 7, resetsAt: '2026-12-14T18:00:00Z' }),
    { available: true, dailyLimit: 20, remainingToday: 7, resetsAt: '2026-12-14T18:00:00Z' },
  );
});

check('nested status shape parses, closed verdict kept', () => {
  assert.deepStrictEqual(
    parseFreeTierStatus({ freeTier: { available: false } }),
    { available: false },
  );
});

check('no explicit boolean verdict means unknown (null), never guessed', () => {
  assert.strictEqual(parseFreeTierStatus(null), null);
  assert.strictEqual(parseFreeTierStatus('yes'), null);
  assert.strictEqual(parseFreeTierStatus({}), null);
  assert.strictEqual(parseFreeTierStatus({ freeTierAvailable: 'true' }), null);
  assert.strictEqual(parseFreeTierStatus({ dailyLimit: 20 }), null);
});

check('junk limit fields dropped, valid ones floored', () => {
  assert.deepStrictEqual(
    parseFreeTierStatus({ freeTierAvailable: true, dailyLimit: -3, remainingToday: 'many' }),
    { available: true },
  );
  assert.deepStrictEqual(
    parseFreeTierStatus({ freeTierAvailable: true, dailyMessageLimit: 30.9 }),
    { available: true, dailyLimit: 30 },
  );
});

// ---- status fetch degradation ---------------------------------------

await checkAsync('fetch: 404 (endpoint not deployed yet) resolves null', async () => {
  const stub = (() => Promise.resolve(new Response('not found', { status: 404 }))) as typeof fetch;
  assert.strictEqual(await fetchFreeTierStatus(stub), null);
});

await checkAsync('fetch: network failure resolves null, never throws', async () => {
  const stub = (() => Promise.reject(new Error('offline'))) as typeof fetch;
  assert.strictEqual(await fetchFreeTierStatus(stub), null);
});

await checkAsync('fetch: non-JSON 200 resolves null', async () => {
  const stub = (() => Promise.resolve(new Response('<html>wake up</html>', { status: 200 }))) as typeof fetch;
  assert.strictEqual(await fetchFreeTierStatus(stub), null);
});

await checkAsync('fetch: real status parses and only the status path is hit', async () => {
  let seenUrl = '';
  const stub = ((url: string) => {
    seenUrl = url;
    return Promise.resolve(new Response(JSON.stringify({ freeTierAvailable: true, dailyLimit: 20 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
  }) as typeof fetch;
  assert.deepStrictEqual(await fetchFreeTierStatus(stub), { available: true, dailyLimit: 20 });
  assert.strictEqual(seenUrl, '/api/free-tier/status');
});

// ---- banner visibility ----------------------------------------------

const keylessVisitor = {
  authLoading: false,
  role: null,
  activeKeysCount: 0,
  keysCountKnown: true,
  serverAvailable: true,
} as const;

check('keyless signed-out visitor sees the banner only when server confirms open', () => {
  assert.strictEqual(shouldShowFreeTierBanner({ ...keylessVisitor }), true);
  assert.strictEqual(shouldShowFreeTierBanner({ ...keylessVisitor, serverAvailable: null }), false);
});

check('signed-in keyless user sees the banner', () => {
  assert.strictEqual(shouldShowFreeTierBanner({ ...keylessVisitor, role: 'user' }), true);
});

check('admin/owner never sees the banner, even keyless', () => {
  assert.strictEqual(shouldShowFreeTierBanner({ ...keylessVisitor, role: 'admin' }), false);
});

check('key holder never sees the banner', () => {
  assert.strictEqual(shouldShowFreeTierBanner({ ...keylessVisitor, activeKeysCount: 3 }), false);
});

check('no flash while auth or keys count is still loading', () => {
  assert.strictEqual(shouldShowFreeTierBanner({ ...keylessVisitor, authLoading: true }), false);
  assert.strictEqual(shouldShowFreeTierBanner({ ...keylessVisitor, keysCountKnown: false }), false);
});

check('server-closed verdict hides the banner; server-open keeps it', () => {
  assert.strictEqual(shouldShowFreeTierBanner({ ...keylessVisitor, serverAvailable: false }), false);
  assert.strictEqual(shouldShowFreeTierBanner({ ...keylessVisitor, serverAvailable: true }), true);
});

// ---- Bengali copy ----------------------------------------------------

check('banner copy: Bengali, free models + train disclosure, sign-in + Keys path, no invented limit', () => {
  const copy = freeTierBannerCopy(null, false);
  assert.ok(copy.title.includes('ফ্রি সার্ভিস'));
  assert.ok(copy.body.includes('ফ্রি মডেল'));
  assert.ok(copy.body.includes('প্রম্পট শেখার'), 'train-on-prompts disclosure');
  assert.ok(copy.body.includes('সাইন ইন'));
  assert.ok(copy.body.includes('Keys ট্যাবে'));
  assert.ok(copy.body.includes('টার্নের সংখ্যার সীমা নেই'), 'no turn-count limit, honestly scoped');
  assert.ok(copy.body.includes('কিছু টুল নেই'), 'tool limits disclosed');
  assert.ok(!/\d/.test(copy.body), 'no invented numbers');
});

check('banner copy: NO TURN LIMIT, server numbers never shown as a limit', () => {
  const copy = freeTierBannerCopy({ available: true, dailyLimit: 20, remainingToday: 7 }, false);
  assert.ok(copy.body.includes('টার্নের সংখ্যার সীমা নেই'), 'no turn-count limit');
  assert.ok(!copy.body.includes('20টি') && !copy.body.includes('7টি'), 'no daily-limit numbers');
  assert.ok(!copy.body.includes('রাত ১২টা'), 'no reset promise');
});

check('banner copy: signed-in variant drops the sign-in prompt', () => {
  const copy = freeTierBannerCopy(null, true);
  assert.ok(!copy.body.includes('Google দিয়ে সাইন ইন করে'));
  assert.ok(copy.body.includes('Keys ট্যাবে'));
});

// ---- cap-hit messages -------------------------------------------------

check('every refusal code has a Bengali fallback with the own-key path or retry', () => {
  for (const code of FREE_TIER_CODES) {
    const msg = freeTierCapMessage(code);
    assert.ok(/[\u0980-\u09FF]/.test(msg), `${code} fallback is Bengali`);
    assert.ok(!msg.includes('429') && !msg.includes('FreeAI'), `${code} leaks no status/upstream`);
  }
  assert.ok(!freeTierCapMessage('FREE_TIER_DAILY_CAP').includes('অনেকেই'));
  assert.ok(!freeTierCapMessage('FREE_TIER_DAILY_CAP').includes('রাত ১২টা'));
});

check('server messageBn always wins over the local fallback', () => {
  assert.strictEqual(
    freeTierCapMessage('FREE_TIER_DAILY_CAP', 'সার্ভারের নিজের বার্তা'),
    'সার্ভারের নিজের বার্তা',
  );
  assert.strictEqual(
    freeTierCapMessage('FREE_TIER_BUSY', '   '),
    freeTierCapMessage('FREE_TIER_BUSY'),
  );
});

check('error-field parsing accepts only known free-tier codes', () => {
  assert.deepStrictEqual(
    parseFreeTierErrorFields({ code: 'FREE_TIER_DAILY_CAP', messageBn: 'শেষ' }),
    { code: 'FREE_TIER_DAILY_CAP', messageBn: 'শেষ' },
  );
  assert.deepStrictEqual(
    parseFreeTierErrorFields({ code: 'FREE_TIER_BUSY' }),
    { code: 'FREE_TIER_BUSY' },
  );
  assert.strictEqual(parseFreeTierErrorFields({ code: 'NO_PROVIDER_KEYS', error: 'x' }), null);
  assert.strictEqual(parseFreeTierErrorFields({ error: 'Server error 429' }), null);
  assert.strictEqual(parseFreeTierErrorFields(null), null);
  assert.ok(isFreeTierCode('FREE_TIER_CLOSED_TODAY'));
  assert.ok(!isFreeTierCode('FREE_TIER_WHATEVER'));
});

check('tagged cap errors are recognised, ordinary errors are not', () => {
  const cap = new Error('শেষ') as Error & { freeTierCode?: string };
  cap.freeTierCode = 'FREE_TIER_DAILY_CAP';
  assert.ok(isFreeTierCapError(cap));
  assert.ok(!isFreeTierCapError(new Error('rate limit 429')));
  assert.ok(!isFreeTierCapError(null));
});

// ---- wiring pins -------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url));
const appSrc = fs.readFileSync(path.join(here, '../../App.tsx'), 'utf8');
const geminiSrc = fs.readFileSync(path.join(here, '../gemini.ts'), 'utf8');

check('gemini.ts tags HTTP + SSE free-tier refusals with freeTierCode', () => {
  assert.ok(geminiSrc.includes('parseFreeTierErrorFields'));
  assert.ok(geminiSrc.includes('freeTierCode'));
});

check('App renders cap hits before the rate-limit classification', () => {
  const capAt = appSrc.indexOf('isFreeTierCapError(err)');
  const rateAt = appSrc.indexOf('const isRateLimit');
  assert.ok(capAt > 0 && rateAt > capAt, 'cap branch precedes isRateLimit');
});

check('banner mounts in both App branches', () => {
  assert.ok(appSrc.includes('topBanner={freeTierBanner}'));
  assert.ok(appSrc.includes('{freeTierBanner}'));
});

console.log(`\ntest-free-tier: ${String(passed)} checks passed`);
