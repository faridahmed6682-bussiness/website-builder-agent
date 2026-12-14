// Pass3 F6 (C07 browser/live + C08 voice) regression tests — Highs first.
// Run: npx tsx server/agent/__tests__/test-pass3-f6-browser-voice.ts
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractTaskNavigationTargets,
  extractTaskNavigationTargetsDetailed,
  assertLiveStartCookieStoreAllowed,
  claimCookieStoreOwner,
  releaseCookieStoreOwner,
  setCookieStoreOwnersFileForTests,
  setLiveSessionOwnersFileForTests,
  setLiveSessionOwnerForTests,
  resetLiveSessionOwnersForTests,
  canAccessLiveSession,
  validateCookieImportText,
  normalizeLiveCookie,
  buildReaderExpression,
  buildFindExpression,
  buildPageTextExpression,
} from '../browserWorker.ts';
import { bindVoiceConversationId } from '../voiceLive.ts';
import { setSessionOwnersFileForTests, resetSessionOwnershipForTests } from '../sessionOwnership.ts';
import { normalizeHistoryUrl } from '../../../src/lib/browserHistory.ts';

const failures: string[] = [];
let checks = 0;
function check(name: string, fn: () => void): void {
  checks += 1;
  try { fn(); } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try { await fn(); } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main(): Promise<void> {
  // ---- C07-H2: SSRF extractor bypass spellings ----
  const has = (task: string, frag: string): boolean =>
    extractTaskNavigationTargets(task).some((t) => t.includes(frag));
  check('scheme without slashes extracted', () => {
    assert.ok(has('open http:127.0.0.1/admin', '127.0.0.1'));
    assert.ok(has('open http:/127.0.0.1', '127.0.0.1'));
    assert.ok(has('open http:\\\\127.0.0.1', '127.0.0.1'));
  });
  check('fullwidth scheme extracted', () => {
    assert.ok(has('open http：／／127.0.0.1', '127.0.0.1'));
  });
  check('tab/newline inside URL extracted', () => {
    assert.ok(has('open http://127.0.0.\t1', '127.0.0.1'));
    assert.ok(has('open ht\ntp://127.0.0.1', '127.0.0.1'));
  });
  check('short loopback forms extracted', () => {
    assert.ok(has('open 127.1', '127.1'));
    assert.ok(has('open 0177.1', '0177.1'));
    assert.ok(has('open 0', '0'));
  });
  check('metadata + private suffix extracted', () => {
    assert.ok(has('open instance-data', 'instance-data'));
    assert.ok(has('open host.corp', 'host.corp'));
    assert.ok(has('open metadata.google.internal', 'metadata.google.internal'));
  });
  check('ordinary cap counted, not truncated silently', () => {
    const many = Array.from({ length: 25 }, (_, i) => `https://example${i}.com/`).join(' ');
    const detailed = extractTaskNavigationTargetsDetailed(many);
    assert.ok(detailed.ordinaryCount > 20, `ordinaryCount=${detailed.ordinaryCount}`);
  });
  check('prose negatives extract nothing', () => {
    assert.deepStrictEqual(extractTaskNavigationTargets('version 10.0.0.5 is out'), []);
    assert.deepStrictEqual(extractTaskNavigationTargets('open the report.pdf'), []);
    assert.deepStrictEqual(extractTaskNavigationTargets('this and/or that'), []);
  });

  // ---- C07-H1: owner cookie store never applies to visitor live ----
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'f6p3-'));
  setCookieStoreOwnersFileForTests(path.join(tmp, 'cookie-owners.json'));
  setLiveSessionOwnersFileForTests(path.join(tmp, 'live-owners.json'));
  try {
    claimCookieStoreOwner('google', 'legacy');
    await checkAsync('visitor start refused while owner store occupied', async () => {
      await assert.rejects(
        () => assertLiveStartCookieStoreAllowed('visitor-pairing-1'),
        (err: unknown) => (err as { status?: number }).status === 403,
      );
    });
    await checkAsync('owner start allowed while store occupied', async () => {
      assert.strictEqual(await assertLiveStartCookieStoreAllowed('legacy'), true);
    });
    await checkAsync('admin start allowed while store occupied', async () => {
      assert.strictEqual(await assertLiveStartCookieStoreAllowed('visitor-pairing-1', true), true);
    });
    check('pre-fix visitor tab created after claim denied', () => {
      setLiveSessionOwnerForTests('tab-after', 'visitor-pairing-1', Date.now());
      assert.strictEqual(canAccessLiveSession('tab-after', 'visitor-pairing-1'), false);
    });
    check('visitor tab created before claim still accessible', () => {
      setLiveSessionOwnerForTests('tab-before', 'visitor-pairing-1', Date.now() - 60_000);
      assert.strictEqual(canAccessLiveSession('tab-before', 'visitor-pairing-1'), true);
    });
    releaseCookieStoreOwner('google');
  } finally {
    resetLiveSessionOwnersForTests();
    setLiveSessionOwnersFileForTests(null);
    setCookieStoreOwnersFileForTests(null);
  }

  // ---- C08: fresh-chat claim-on-first-use still works ----
  setSessionOwnersFileForTests(path.join(tmp, 'session-owners.json'));
  try {
    const freshId = `session_${'c'.repeat(32)}`;
    check('fresh session_<32hex> binds for caller', () => {
      assert.strictEqual(bindVoiceConversationId(freshId, 'pair-p3-a'), freshId);
    });
    check('claimed id refused for another pairing', () => {
      assert.strictEqual(bindVoiceConversationId(freshId, 'pair-p3-b'), null);
    });
  } finally {
    resetSessionOwnershipForTests();
    setSessionOwnersFileForTests(null);
  }

  // ---- C07-M5: expressions parse + carry budgets/visibility ----
  check('reader/find/page-text expressions parse', () => {
    for (const expr of [buildReaderExpression(), buildFindExpression('hello', 0), buildPageTextExpression()]) {
      assert.doesNotThrow(() => new Function(`return (${expr});`));
      assert.ok(expr.length < 60_000, `expression too long: ${expr.length}`);
    }
    assert.ok(buildReaderExpression().includes('checkVisibility'));
  });

  // ---- C07-L4: import forces secure field ----
  check('cookie import forces secure TRUE', () => {
    const line = '.example.com\tTRUE\t/\tFALSE\t1893456000\tSID\tvalue1';
    const out = validateCookieImportText(line, 'site');
    assert.ok(out.includes('\tTRUE\t1893456000\t'), out);
  });

  // ---- C07-L10: harvested cookie normalisation ----
  check('sameSite None without secure normalised', () => {
    const c = normalizeLiveCookie({ name: 'a', value: 'v', domain: '.example.com', sameSite: 'None' });
    assert.ok(c && c.secure === true);
  });

  // ---- C07-L3: history token stripping ----
  check('compound token path + innocuous query token stripped', () => {
    const a = normalizeHistoryUrl('https://example.com/reset-password/abcdef123456');
    assert.ok(a === null || !a.includes('abcdef123456'), String(a));
    const b = normalizeHistoryUrl(`https://example.com/cb?x=${'A'.repeat(40)}`);
    assert.ok(b === null || !b.includes('A'.repeat(40)), String(b));
  });

  if (failures.length) {
    console.error(`FAIL ${failures.length}/${checks}`);
    for (const f of failures) console.error(' -', f);
    process.exit(1);
  }
  console.log(`PASS ${checks}/${checks} pass3-f6 checks`);
}

void main();
