// Pass5 residuals regression tests.
// Run: npx tsx server/agent/__tests__/test-pass5-residuals.ts
//
// HIGH: execBuildSite's runBrowseTask + download runBrowseJob create
// worker browser contexts where the GLOBAL google/site cookie stores
// apply — both must pass assertBrowseCookieStoreAllowed (Pass4 H1
// gate), including a store occupied DURING the build.
// M5: cloudSessionSync parseStoredMessage imageUrl allowlist +
// imageUrls preserved (filtered, capped); live SSE image events and
// turn-status snapshot images in gemini.ts allowlisted the same way
// (Pass4 M5 allowedChatImageUrl).
//
// No live services: worker fetch stubbed, temp cwd, fake fixtures.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

process.env.BROWSER_WORKER_URL = 'http://worker.test';
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests';
process.env.BROWSER_WORKER_URL2 = '';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pass5-residuals-'));
fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'projects'), { recursive: true });
process.chdir(tmp);

const { executeNexusTool } = await import('../nexusTools.ts');
const {
  claimCookieStoreOwner,
  releaseCookieStoreOwner,
  setCookieStoreOwnersFileForTests,
} = await import('../browserWorker.ts');
const { registerPairing, setPairingRegistryFileForTests } = await import('../pairingRegistry.ts');
const { setBrowseJobsFileForTests, resetBrowseJobsForTests } = await import('../browseJobRegistry.ts');
const { parseCloudSession } = await import('../../../src/lib/cloudSessionSync.ts');
const { chatWithAI, parseTurnStatusSnapshot } = await import('../../../src/lib/gemini.ts');

setPairingRegistryFileForTests(path.join(tmp, 'pairings.json'));
registerPairing('owner-pairing-p5'); // first registered = owner
setCookieStoreOwnersFileForTests(path.join(tmp, 'cookie-owners.json'));
setBrowseJobsFileForTests(path.join(tmp, 'browse-jobs.json'));
resetBrowseJobsForTests();

// Worker stub: browse summary is switchable; optionally occupies the
// google cookie store mid-build (between browse and download job).
const workerCalls: string[] = [];
let browseSummary = 'built DOWNLOAD: NONE FILES: 0';
let claimStoreOnBrowse = false;
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
const workerFetch = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  if (url.startsWith('http://worker.test/')) {
    workerCalls.push(`${method} ${url}`);
    if (url.endsWith('/api/browse')) {
      if (claimStoreOnBrowse) claimCookieStoreOwner('google', 'legacy');
      return Promise.resolve(json({ result: browseSummary }));
    }
    if (url.endsWith('/api/job') && method === 'POST') return Promise.resolve(json({ jobId: 'job-p5' }));
    if (/\/api\/job\/[^/]+$/.test(url)) return Promise.resolve(json({ jobId: 'job-p5', status: 'done', result: '{}' }));
    return Promise.resolve(json({ ok: false, error: 'not found' }, 404));
  }
  return Promise.resolve(json({ ok: false, error: 'unexpected fetch' }, 404));
};
globalThis.fetch = workerFetch;

const BUILD_ARGS = { builder: 'lovable', prompt: 'make a shop' };

// ---- HIGH: store occupied -> visitor/no-pairing build_site refused ----
claimCookieStoreOwner('google', 'legacy');
try {
  await check('HIGH visitor build_site refused while store occupied, no worker call', async () => {
    workerCalls.length = 0;
    const res = await executeNexusTool('build_site', BUILD_ARGS,
      { sessionId: 'sess-visitor-p5', pairingId: 'visitor-pairing-p5' });
    assert.ok((res.error ?? '').includes('owner-only'), JSON.stringify(res));
    assert.deepStrictEqual(workerCalls, []);
  });
  await check('HIGH no-pairing build_site refused (null is not the legacy owner)', async () => {
    workerCalls.length = 0;
    const res = await executeNexusTool('build_site', BUILD_ARGS,
      { sessionId: 'sess-nopair-p5', pairingId: null });
    assert.ok((res.error ?? '').includes('owner-only'), JSON.stringify(res));
    assert.deepStrictEqual(workerCalls, []);
  });
  await check('HIGH owner build_site still reaches the worker', async () => {
    workerCalls.length = 0;
    const res = await executeNexusTool('build_site', BUILD_ARGS,
      { sessionId: 'sess-owner-p5', pairingId: 'owner-pairing-p5' });
    assert.ok(!res.error, JSON.stringify(res));
    assert.ok(workerCalls.some((c) => c.endsWith('/api/browse')), workerCalls.join(','));
  });
} finally {
  releaseCookieStoreOwner('google');
}

// ---- HIGH: store occupied DURING build -> download job re-gated ----
await check('HIGH download runBrowseJob re-gated when store fills mid-build', async () => {
  workerCalls.length = 0;
  browseSummary = 'built DOWNLOAD: https://example.com/site.zip FILES: 3';
  claimStoreOnBrowse = true;
  try {
    const res = await executeNexusTool('build_site', BUILD_ARGS,
      { sessionId: 'sess-visitor2-p5', pairingId: 'visitor-pairing-p5' });
    assert.ok((res.error ?? '').includes('owner-only'), JSON.stringify(res));
    assert.ok(workerCalls.some((c) => c.endsWith('/api/browse')), workerCalls.join(','));
    assert.ok(!workerCalls.some((c) => c.includes('/api/job')), workerCalls.join(','));
  } finally {
    claimStoreOnBrowse = false;
    browseSummary = 'built DOWNLOAD: NONE FILES: 0';
    releaseCookieStoreOwner('google');
  }
});

// ---- M5: cloud session image allowlist + imageUrls preserved ----
await check('M5 cloud imageUrl allowlisted, imageUrls preserved filtered+capped', () => {
  const many = Array.from({ length: 15 }, (_, i) => `/generated/${String(i)}.png`);
  const session = parseCloudSession({
    id: 'session_p5', title: 'T', createdAt: 1, updatedAt: 2,
    messages: [
      {
        role: 'model', parts: [{ text: 'a' }],
        imageUrl: 'https://evil.example/track.png',
        imageUrls: ['https://evil.example/x.png', '/generated/a.png',
          'https://image.pollinations.ai/prompt/cat', 'javascript:alert(1)', 42],
      },
      {
        role: 'model', parts: [{ text: 'b' }],
        imageUrl: '/generated/latest.png', imageUrls: many,
      },
      {
        role: 'user', parts: [{ text: 'c' }],
        imageUrl: 'data:image/jpeg;base64,AAAA',
      },
    ],
  });
  assert.ok(session);
  const msgs = session.messages as unknown as Array<Record<string, unknown>>;
  assert.strictEqual(msgs[0].imageUrl, undefined, 'foreign imageUrl dropped');
  assert.deepStrictEqual(msgs[0].imageUrls,
    ['/generated/a.png', 'https://image.pollinations.ai/prompt/cat']);
  assert.strictEqual(msgs[1].imageUrl, '/generated/latest.png');
  assert.deepStrictEqual(msgs[1].imageUrls, many.slice(-12), 'capped at last 12');
  assert.strictEqual(msgs[2].imageUrl, 'data:image/jpeg;base64,AAAA');
});

// ---- M5: snapshot images allowlisted ----
await check('M5 snapshot latestImageUrl/imageUrls allowlisted', () => {
  const snap = parseTurnStatusSnapshot({
    exists: true, turnId: 't1', sessionId: 's1', status: 'done',
    startedAt: 1, updatedAt: 2,
    latestImageUrl: 'https://evil.example/track.png',
    imageUrls: ['https://evil.example/x.png', '/generated/a.png'],
  });
  assert.ok(snap);
  assert.strictEqual(snap.latestImageUrl, undefined);
  assert.deepStrictEqual(snap.imageUrls, ['/generated/a.png']);
  const ok = parseTurnStatusSnapshot({
    exists: true, turnId: 't1', sessionId: 's1', status: 'done',
    startedAt: 1, updatedAt: 2, latestImageUrl: '/generated/a.png',
  });
  assert.strictEqual(ok?.latestImageUrl, '/generated/a.png');
});

// ---- M5: live SSE image events allowlisted ----
await check('M5 live SSE foreign image dropped, allowed kept', async () => {
  const body = [
    'data: {"type":"turn_started","turnId":"t1"}',
    'data: {"type":"image","imageUrl":"https://evil.example/track.png"}',
    'data: {"type":"image","imageUrl":"/generated/cat.png"}',
    'data: {"type":"image","imageUrl":"javascript:alert(1)"}',
    'data: {"type":"done","fullText":"ok"}',
    '',
  ].join('\n\n');
  globalThis.fetch = () => Promise.resolve(new Response(body, {
    status: 200, headers: { 'Content-Type': 'text/event-stream' },
  }));
  try {
    let latest: string | undefined;
    let imgs: string[] = [];
    await chatWithAI(
      [{ role: 'user', parts: [{ text: 'hi' }] }],
      (_t: string, img?: string, list?: string[]) => { latest = img; imgs = list ?? []; },
      () => undefined, 'coding', () => undefined, () => undefined, 's1',
    );
    assert.strictEqual(latest, '/generated/cat.png');
    assert.deepStrictEqual(imgs, ['/generated/cat.png']);
  } finally {
    globalThis.fetch = workerFetch;
  }
});

setCookieStoreOwnersFileForTests(null);
setPairingRegistryFileForTests(null);

if (failures.length > 0) {
  console.error(`test-pass5-residuals: ${String(failures.length)}/${String(checks)} FAILED`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-pass5-residuals: ${String(checks)}/${String(checks)} passed`);
