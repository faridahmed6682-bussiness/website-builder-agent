// Pass1 F6 (A07 browser + A08 voice) regression tests.
// Run: npx tsx server/agent/__tests__/test-pass1-f6-browser-voice.ts
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPrivateOrReservedIp, fetchUrlRefusal, fetchAllowlisted } from '../ssrfFetch.ts';
import {
  extractTaskNavigationTargets,
  validateWorkerBaseUrl,
  pinnedWorkerBase,
  validateLiveAction,
  validateLiveInput,
  validateLiveSessionCookies,
  cleanLiveSessionCookies,
  validateCookieImportText,
  sanitizeLiveOwnersSnapshot,
  sanitizeCookieStoreClaims,
} from '../browserWorker.ts';
import { isOwnRouterKey } from '../../router/keys.ts';
import { registerLiveTabs, liveKeepAliveCount } from '../liveKeepAlive.ts';
import { bindVoiceConversationId, mapLiveServerMessage } from '../voiceLive.ts';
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
  // A08-01 own-key predicate: env/legacy never count for visitors.
  check('env key is not own', () => {
    assert.strictEqual(isOwnRouterKey({ id: 'env-gemini-1', source: 'env' }, 'pair-a'), false);
  });
  check('legacy key is not own for cookie-less legacy caller', () => {
    assert.strictEqual(isOwnRouterKey({ id: 'k1', source: 'dashboard', addedBy: null }, 'legacy'), false);
  });
  check('own stamped key counts', () => {
    assert.strictEqual(isOwnRouterKey({ id: 'k1', source: 'dashboard', addedBy: 'pair-a' }, 'pair-a'), true);
  });
  check('other pairing key does not count', () => {
    assert.strictEqual(isOwnRouterKey({ id: 'k1', source: 'dashboard', addedBy: 'pair-b' }, 'pair-a'), false);
  });
  check('uid-stamped key counts only for same uid', () => {
    const e = { id: 'k1', source: 'pool' as const, googleSub: 'uid-1' };
    assert.strictEqual(isOwnRouterKey(e, 'pair-a', 'uid-1'), true);
    assert.strictEqual(isOwnRouterKey(e, 'pair-a', 'uid-2'), false);
    assert.strictEqual(isOwnRouterKey(e, 'pair-a', null), false);
  });

  // A07-M2 IPv6 translation prefixes.
  check('NAT64 local-use embedding private v4 is private', () => {
    assert.strictEqual(isPrivateOrReservedIp('64:ff9b:1:0:0:0:7f00:1'), true);
  });
  check('SIIT embedding private v4 is private', () => {
    assert.strictEqual(isPrivateOrReservedIp('::ffff:0:7f00:1'), true);
  });
  check('6to4 and Teredo refused', () => {
    assert.strictEqual(isPrivateOrReservedIp('2002:7f00:1::1'), true);
    assert.strictEqual(isPrivateOrReservedIp('2001:0:7f00:1::1'), true);
  });
  check('public v6 stays public', () => {
    assert.strictEqual(isPrivateOrReservedIp('2606:4700:4700::1111'), false);
  });

  // A07-M1 embedded credentials refused.
  await checkAsync('embedded URL credentials refused', async () => {
    const refusal = await fetchUrlRefusal('https://user:pass@example.com/');
    assert.ok(refusal && /credentials/i.test(refusal));
  });

  // A07-M1 cross-origin redirect strips credential-shaped headers.
  await checkAsync('cross-origin redirect strips pairing/api-key headers', async () => {
    const seen: Array<Record<string, string>> = [];
    const fetchImpl = async (_url: string, init?: RequestInit): Promise<Response> => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
      seen.push(headers);
      if (seen.length === 1) {
        return new Response(null, { status: 302, headers: { location: 'https://other.example/x' } });
      }
      return new Response('ok', { status: 200 });
    };
    // example.com resolves publicly in the gate's test allowance only
    // for .test/.example suffixes under NODE_ENV=test; use those.
    process.env.NODE_ENV = 'test';
    const res = await fetchAllowlisted('https://a.example/start', {
      headers: {
        authorization: 'Bearer x',
        cookie: 'a=b',
        'x-nexus-pairing': 'p'.repeat(32),
        'x-api-key': 'secret',
        'x-custom': 'keep',
        accept: 'text/html',
      },
      fetchImpl: fetchImpl as never,
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(seen.length, 2);
    assert.strictEqual(seen[1].authorization, undefined);
    assert.strictEqual(seen[1].cookie, undefined);
    assert.strictEqual(seen[1]['x-nexus-pairing'], undefined);
    assert.strictEqual(seen[1]['x-api-key'], undefined);
    // Pass3 C17-L5: cross-origin hops keep ONLY the safe allowlist —
    // a custom header can carry a secret too, so x-custom drops;
    // allowlisted accept survives.
    assert.strictEqual(seen[1]['x-custom'], undefined);
    assert.strictEqual(seen[1].accept, 'text/html');
  });

  // A07-H3 bare-domain extraction.
  check('bare private-resolving domains extracted', () => {
    assert.ok(extractTaskNavigationTargets('Open 127.0.0.1.nip.io and read it').length > 0);
    assert.ok(extractTaskNavigationTargets('open lvh.me please').length > 0);
    assert.ok(extractTaskNavigationTargets('go to localtest.me').length > 0);
  });
  check('spaced-dot spelling extracted', () => {
    assert.ok(extractTaskNavigationTargets('open 127.0.0.1. nip. io now').length > 0);
  });
  check('ordinary prose and file names not extracted', () => {
    assert.deepStrictEqual(extractTaskNavigationTargets('open the report.pdf and read notes.txt'), []);
  });

  // A07-M7 worker URL validation/pinning.
  check('worker URL validation', () => {
    assert.strictEqual(validateWorkerBaseUrl('https://worker.example.com/'), 'https://worker.example.com');
    assert.strictEqual(validateWorkerBaseUrl('http://worker.example.com'), null);
    assert.strictEqual(validateWorkerBaseUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
    assert.strictEqual(validateWorkerBaseUrl('https://user:pass@worker.example.com'), null);
    assert.strictEqual(validateWorkerBaseUrl('https://worker.example.com/?x=1'), null);
  });
  check('recorded worker URL pinned to configured workers', () => {
    const cfg = { primaryUrl: 'https://primary.example.com', secondaryUrl: 'https://secondary.example.com', key: 'k' };
    assert.strictEqual(pinnedWorkerBase(cfg as never, 'https://secondary.example.com'), 'https://secondary.example.com');
    assert.strictEqual(pinnedWorkerBase(cfg as never, 'https://evil.example.com'), 'https://primary.example.com');
    assert.strictEqual(pinnedWorkerBase(cfg as never, undefined), 'https://primary.example.com');
  });

  // A07-M9/L7 validator caps.
  check('action validator caps and enums', () => {
    assert.ok('error' in validateLiveAction('click', { selector: '#a', button: 'sideways' }));
    assert.ok('error' in validateLiveAction('type', { selector: '#a', text: 'x'.repeat(10_001) }));
    assert.ok('error' in validateLiveAction('hover', { selector: '#a', x: 1, y: 2 }));
    assert.ok(!('error' in validateLiveAction('click', { selector: '#a', button: 'left' })));
  });
  check('input validator caps and enums', () => {
    assert.ok('error' in validateLiveInput({ type: 'click', x: 1, y: 2, clickCount: 99 }));
    assert.ok('error' in validateLiveInput({ type: 'scroll', x: 1, y: 2, deltaY: 999_999 }));
    assert.ok('error' in validateLiveInput({ type: 'key', key: 'Enter', kind: 'explode' }));
    assert.ok(!('error' in validateLiveInput({ type: 'key', key: 'Enter', kind: 'press' })));
  });

  // A07-M8 cookie inject cleaning.
  check('cookie inject validation and cleaning', () => {
    assert.ok(validateLiveSessionCookies([{ name: 'bad name', value: 'v' }]));
    assert.ok(validateLiveSessionCookies([{ name: 'a', value: 'v; injected=1' }]));
    assert.ok(validateLiveSessionCookies([{ name: 'a', value: 'v', domain: 'not a domain' }]));
    assert.ok(validateLiveSessionCookies([{ name: 'a', value: 'v', expires: Number.NaN }]));
    assert.strictEqual(validateLiveSessionCookies([{ name: 'a', value: 'v', domain: '.example.com', path: '/' }]), null);
    const cleaned = cleanLiveSessionCookies([
      { name: 'a', value: 'v', domain: '.example.com', path: '/', expires: 1893456000, httpOnly: true, url: 'https://evil.example' },
    ]);
    assert.deepStrictEqual(cleaned, [{ name: 'a', value: 'v', domain: '.example.com', path: '/', expires: 1893456000, httpOnly: true }]); // Pass2 B07-H2: flags preserved, url stripped
  });

  // A07-L10 import pre-validation.
  check('cookie import validation strips non-Google lines for google store', () => {
    const text = [
      '# Netscape HTTP Cookie File',
      '.google.com\tTRUE\t/\tTRUE\t1893456000\tSID\tvalue1',
      '.evil.example\tTRUE\t/\tTRUE\t1893456000\tX\tvalue2',
    ].join('\n');
    const out = validateCookieImportText(text, 'google');
    assert.ok(out.includes('google.com'));
    assert.ok(!out.includes('evil.example'));
    assert.throws(() => validateCookieImportText('not a cookie file', 'site'));
    assert.throws(() => validateCookieImportText('.evil.example\tTRUE\t/\tTRUE\t1893456000\tX\tv', 'google'));
  });

  // A07-M11 snapshot sanitising.
  check('live owner snapshot sanitised and capped', () => {
    const raw: Record<string, unknown> = {
      good1: { owner: 'pair-a', createdAtMs: Date.now() + 10_000_000, workerUrl: 'https://evil.example.com/?x=1' },
      'bad id!': { owner: 'pair-a', createdAtMs: 1 },
      good2: { owner: 'bad owner!', createdAtMs: 1 },
    };
    const out = sanitizeLiveOwnersSnapshot(raw);
    assert.deepStrictEqual(Object.keys(out), ['good1']);
    assert.ok(out.good1.createdAtMs <= Date.now());
    assert.strictEqual(out.good1.workerUrl, undefined);
  });
  check('cookie claims sanitised', () => {
    const out = sanitizeCookieStoreClaims({
      google: { owner: 'pair-a', claimedAt: Date.now() + 10_000_000 },
      site: { owner: 'bad owner!', claimedAt: 1 },
    });
    assert.strictEqual(out.google?.owner, 'pair-a');
    assert.ok((out.google?.claimedAt ?? 0) <= Date.now());
    assert.strictEqual(out.site, null);
  });

  // A07-L8 keepalive foreign owner cannot refresh.
  check('keepalive foreign owner does not refresh entry', () => {
    const id = `f6-keepalive-${Date.now().toString(36)}`;
    assert.strictEqual(registerLiveTabs([id], { ownerKey: 'pair-owner-a' }), 1);
    assert.strictEqual(registerLiveTabs([id], { ownerKey: 'pair-foreign-b' }), 0);
    assert.ok(liveKeepAliveCount() >= 1);
  });

  // A08-08 voice bind never claims arbitrary ids.
  check('voice bind refuses unclaimed arbitrary id, allows own default', () => {
    const pair = 'f'.repeat(32);
    assert.strictEqual(bindVoiceConversationId('some-random-chat-id-f6', pair), null);
    assert.strictEqual(bindVoiceConversationId(`voice-${pair}`, pair), `voice-${pair}`);
    assert.strictEqual(bindVoiceConversationId('default', pair), null);
  });

  // A08-09 goAway/resumption mapping.
  check('live message maps goAway and resumption handle', () => {
    const mapped = mapLiveServerMessage({
      goAway: { timeLeft: '30s' },
      sessionResumptionUpdate: { newHandle: 'handle-1', resumable: true },
    } as never);
    assert.strictEqual(mapped.goAway?.timeLeft, '30s');
    assert.strictEqual(mapped.sessionResumptionUpdate?.newHandle, 'handle-1');
  });

  // A08-10/13 TTS key in header, truncation signalled.
  await checkAsync('TTS sends key in header and signals truncation', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      seenUrl = String(url);
      new Headers(init?.headers).forEach((v, k) => { seenHeaders[k] = v; });
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAAAA==' } }] } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const result = await speakText('x'.repeat(6000), {
      keys: ['test-key-123456'],
      fetchImpl: fetchImpl as never,
      keyStore: { lease: async () => true, release: async () => undefined },
      keyUsable: async () => true,
    } as never);
    assert.ok(!seenUrl.includes('key='));
    assert.strictEqual(seenHeaders['x-goog-api-key'], 'test-key-123456');
    assert.strictEqual(result.truncated, true);
    assert.strictEqual(result.spokenChars, 5000);
    assert.strictEqual(result.originalChars, 6000);
  });


  // Route wiring (inside startServer — source-level, repo pattern):
  // the Critical live-browser visitor gate + cookie-values owner-only
  // + voice HTTP gate-before-body-parse must stay wired.
  check('live-browser visitor gate + cookie owner-only + voice gate wiring', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    const serverSrc = readFileSync(path.join(root, 'server.ts'), 'utf8');
    for (const needle of [
      'LIVE_BROWSER_PAIRING_REQUIRED',
      'LIVE_BROWSER_OWN_KEY_REQUIRED',
      'LIVE_BROWSER_GATE_UNAVAILABLE',
      'COOKIE_VALUES_OWNER_ONLY',
      "res.setHeader('Cache-Control', 'no-store')",
      'voiceGateGuard',
      'VOICE_GATE_UNAVAILABLE',
      'voiceCallerGated',
    ]) assert.ok(serverSrc.includes(needle), `server.ts missing ${needle}`);
    const liveMw = serverSrc.indexOf("app.use('/api/browser/live'");
    const liveStart = serverSrc.indexOf("app.post('/api/browser/live/start'");
    assert.ok(liveMw >= 0 && liveStart > liveMw, 'live gate middleware must mount before live routes');
    const transcribe = serverSrc.indexOf("'/api/voice/transcribe'");
    const rawParse = serverSrc.indexOf("express.raw({ type: 'audio/*'", transcribe);
    const gateAt = serverSrc.indexOf('voiceGateGuard', transcribe);
    assert.ok(transcribe >= 0 && gateAt > transcribe && rawParse > gateAt,
      'voice gate must run before the raw audio body parse');
  });

  console.log(`pass1-f6: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  if (failures.length) {
    for (const f of failures) console.error(`FAIL ${f}`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
