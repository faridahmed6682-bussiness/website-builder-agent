// Pass2 F6 (B07 browser/live + B08 voice) regression tests — Highs first.
// Run: npx tsx server/agent/__tests__/test-pass2-f6-browser-voice.ts
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractTaskNavigationTargets,
  screenshotAuthCookies,
  validateLiveSessionCookies,
  cleanLiveSessionCookies,
  validateLiveAction,
} from '../browserWorker.ts';
import { bindVoiceConversationId } from '../voiceLive.ts';
import { setSessionOwnersFileForTests, resetSessionOwnershipForTests } from '../sessionOwnership.ts';
import { isValidBrowseJobId } from '../browseJobRegistry.ts';
import { registerLiveTabs } from '../liveKeepAlive.ts';
import { normalizeHistoryUrl, loadAddressHistory, ADDRESS_HISTORY_KEY } from '../../../src/lib/browserHistory.ts';
import { speakText } from '../voiceTts.ts';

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
  // ---- B07-H1: SSRF extractor spellings + cap bypass ----
  check('decimal loopback extracted', () => {
    assert.ok(extractTaskNavigationTargets('open 2130706433 and read it').some((t) => t.includes('2130706433')));
  });
  check('hex loopback extracted', () => {
    assert.ok(extractTaskNavigationTargets('go to 0x7f000001').some((t) => t.includes('0x7f000001')));
  });
  check('spaced-dot loopback extracted', () => {
    assert.ok(extractTaskNavigationTargets('open 127. 0. 0. 1').some((t) => t.includes('127.0.0.1')));
  });
  check('unicode-dot loopback extracted', () => {
    assert.ok(extractTaskNavigationTargets('open 127。0。0。1').some((t) => t.includes('127.0.0.1')));
  });
  check('benign targets cannot crowd out loopback', () => {
    const benign = Array.from({ length: 25 }, (_, i) => `https://example${i}.com/page`).join(' ');
    const targets = extractTaskNavigationTargets(`${benign} then open 127.0.0.1`);
    assert.ok(targets.some((t) => t.includes('127.0.0.1')), 'loopback crowded out');
    assert.ok(targets[0].includes('127.0.0.1'), 'risky target must come first');
  });
  check('ordinary prose extracts nothing', () => {
    assert.deepStrictEqual(extractTaskNavigationTargets('open the report.pdf and read notes.txt'), []);
    assert.deepStrictEqual(extractTaskNavigationTargets('version 10.0.0.5 is out'), []);
  });

  // ---- B07-H2: cookie flags survive harvest/clean/re-inject ----
  check('screenshot auth cookies carry flags', () => {
    process.env.SITE_URL = 'https://site.example.com';
    try {
      const cookies = screenshotAuthCookies('https://site.example.com/projects', 'a'.repeat(32));
      assert.ok(cookies && cookies.length === 1);
      assert.strictEqual(cookies[0].httpOnly, true);
      assert.strictEqual(cookies[0].secure, true);
      assert.strictEqual(cookies[0].sameSite, 'Lax');
    } finally {
      delete process.env.SITE_URL;
    }
  });
  check('harvested flags survive clean + validation', () => {
    const harvested = [{
      name: 'SID', value: 'v', domain: '.example.com', path: '/',
      expires: 1893456000, httpOnly: true, secure: true, sameSite: 'Strict' as const,
      url: 'https://evil.example',
    }];
    assert.strictEqual(validateLiveSessionCookies(harvested), null);
    const cleaned = cleanLiveSessionCookies(harvested);
    assert.deepStrictEqual(cleaned, [{
      name: 'SID', value: 'v', domain: '.example.com', path: '/',
      expires: 1893456000, httpOnly: true, secure: true, sameSite: 'Strict',
    }]);
  });
  check('sameSite None without secure refused; deletion cookie round-trips', () => {
    assert.ok(validateLiveSessionCookies([{ name: 'a', value: 'v', sameSite: 'None' }]));
    assert.strictEqual(
      validateLiveSessionCookies([{ name: 'a', value: '', domain: '.example.com', path: '/', expires: 0, httpOnly: true }]),
      null,
    );
    const cleaned = cleanLiveSessionCookies([{ name: 'a', value: '', domain: '.example.com', path: '/', expires: 0, httpOnly: true }]);
    assert.strictEqual(cleaned.length, 1);
    assert.strictEqual(cleaned[0].value, '');
  });

  // ---- B08-H1: fresh chat live call binds; others cannot steal ----
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'f6-owners-'));
  setSessionOwnersFileForTests(path.join(tmp, 'session-owners.json'));
  try {
    const freshId = `session_${'b'.repeat(32)}`;
    check('fresh unclaimed session id binds for caller', () => {
      assert.strictEqual(bindVoiceConversationId(freshId, 'pair-f6-a'), freshId);
    });
    check('claimed id refused for another pairing', () => {
      assert.strictEqual(bindVoiceConversationId(freshId, 'pair-f6-b'), null);
    });
    check('arbitrary unclaimed id still refused', () => {
      assert.strictEqual(bindVoiceConversationId('my-chat-1', 'pair-f6-a'), null);
    });
  } finally {
    resetSessionOwnershipForTests();
    setSessionOwnersFileForTests(null);
  }

  // ---- B08-H2/B07-M1: slot leak guard is before the increment ----
  check('voice gate checks disconnect before slot increment', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const server = readFileSync(path.join(here, '..', '..', '..', 'server.ts'), 'utf8');
    const gate = server.slice(server.indexOf('function voiceGateGuard'));
    const disconnectCheck = gate.indexOf('res.destroyed || res.writableEnded || req.aborted');
    const increment = gate.indexOf('voiceHttpInFlight += 1');
    assert.ok(disconnectCheck >= 0 && increment > disconnectCheck, 'disconnect check must precede increment');
    assert.ok(server.includes("voiceGateGuard('groq')"), 'transcribe gates on groq');
    assert.ok(server.includes("voiceGateGuard('gemini')"), 'speak gates on gemini');
  });

  // ---- Extras ----
  check('prototype action keys do not throw', () => {
    const out = validateLiveAction('constructor', {});
    assert.ok('error' in out);
  });
  check('browse job id validator is shared-shape', () => {
    assert.strictEqual(isValidBrowseJobId('job_123-abc'), true);
    assert.strictEqual(isValidBrowseJobId('job/with/slash'), false);
    assert.strictEqual(isValidBrowseJobId('x'.repeat(129)), false);
    assert.strictEqual(isValidBrowseJobId(''), false);
  });
  check('history token path segments stripped + storage rewritten', () => {
    const url = normalizeHistoryUrl('https://example.com/reset/Ab3dEf6hIjKlMnOpQrStUvWxYz0123456789');
    assert.ok(url && !url.includes('Ab3dEf6h'), `token leaked: ${url}`);
    const store = new Map<string, string>();
    store.set(ADDRESS_HISTORY_KEY, JSON.stringify(['https://example.com/magic/Ab3dEf6hIjKlMnOpQrStUvWxYz0123456789']));
    const loaded = loadAddressHistory({
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    });
    assert.ok(!loaded.join(' ').includes('Ab3dEf6h'));
    assert.ok(!(store.get(ADDRESS_HISTORY_KEY) || '').includes('Ab3dEf6h'), 'storage not rewritten');
  });
  check('keep-alive touch throw is not accepted', () => {
    const accepted = registerLiveTabs(['tab-f6-throw'], {
      ownerKey: 'owner-f6',
      touch: () => { throw new Error('boom'); },
    });
    assert.strictEqual(accepted, 0);
  });
  await checkAsync('TTS deterministic 400 makes exactly one attempt', async () => {
    let calls = 0;
    const result = await speakText('hello', {
      keys: ['f6-key-one', 'f6-key-two', 'f6-key-three'],
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify({ error: { message: 'bad request' } }), { status: 400 });
      },
    } as never).catch((err: unknown) => err);
    assert.ok(result instanceof Error || (result as { error?: string })?.error, 'expected failure');
    assert.strictEqual(calls, 1);
  });

  if (failures.length) {
    console.error(`FAIL ${failures.length}/${checks}`);
    for (const f of failures) console.error(' -', f);
    process.exit(1);
  }
  console.log(`PASS ${checks}/${checks} pass2-f6 checks`);
}

void main();
