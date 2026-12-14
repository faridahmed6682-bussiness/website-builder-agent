// Browser-parity Phase 4 — sign-in & challenges: per-session cookie
// proxy, resume that actually restores state, all-sites cookie import.
//
// Run: npx tsx server/agent/__tests__/test-browser-signin.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for the worker's
// /api/live/:id/cookies (GET harvest / POST inject),
// /api/live/site-cookies (GET/POST/DELETE) and /api/job/:id/resume.
//
// Cases:
//   getLiveSessionCookies — harvests + normalises (drops entries with
//     no name/value); a dead session throws before any resume.
//   setLiveSessionCookies — posts the array, returns applied/skipped;
//     an empty array throws before any fetch.
//   getSiteCookiesStatus / importSiteCookies / clearSiteCookies — the
//     all-sites store; a non-Google domain (facebook.com) is kept in
//     the status, and empty text throws before any fetch.
//   Tool definition + CORE_TOOL_NAMES — browse_resume gains a
//     sessionId param; no new tools in Phase 4, CORE is 100 after Phase 6 + precise-edit tools.
//   executeNexusTool browse_resume — with a sessionId arg, and with
//     the turn's active tab as fallback, the resume POST carries the
//     harvested cookies (not []); with no live tab it resumes with []
//     and says so; with a dead session it errors and never resumes.
//   Static — server.ts has the per-session cookie proxy routes and the
//     site-cookies routes, each per-session route owner-checked
//     (S18-H8, sliced); the panel renders both cookie imports; the
//     matrix + pause message now say resume harvests the tab\'s cookies.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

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

// Fake keys (obviously not real) — env is read at import time by the
// model-chain modules, so set it before the imports below.
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.GEMINI_API_KEY;
process.env.FREE_LLM_API_ROUTING = 'off';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests-only';

const {
  getLiveSessionCookies,
  setLiveSessionCookies,
  getSiteCookiesStatus,
  importSiteCookies,
  clearSiteCookies,
} = await import('../browserWorker.ts');
const { nexusTools, executeNexusTool } = await import('../nexusTools.ts');
const { CORE_TOOL_NAMES } = await import('../geminiService.ts');
const { getNexusSystemInstruction } = await import('../websiteDeployer.ts');
const {
  recordBrowseJob,
  setBrowseJobsFileForTests,
  resetBrowseJobsForTests,
} = await import('../browseJobRegistry.ts');

// ---------------------------------------------------------------------------
// Fetch stub (worker cookies + job resume)
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

let lastResumeBody: Record<string, unknown> | null = null;
let resumeCalls = 0;

const HARVESTED = [
  { name: 'c_user', value: '123', domain: '.facebook.com', path: '/', expires: 1896456000 },
  { name: 'sess', value: 'abc', domain: 'shop.example', path: '/' },
  { name: '', value: 'no-name' },
  { value: 'no-name-either', domain: 'example.com' },
];

globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  const cookiesMatch = url.match(/\/api\/live\/([^/]+)\/cookies$/);
  const siteCookiesMatch = url.match(/\/api\/live\/site-cookies$/);
  const resumeMatch = url.match(/\/api\/job\/([^/]+)\/resume$/);
  let parsed: Record<string, unknown> = {};
  try {
    const bodyText = typeof init?.body === 'string' ? init.body : '{}';
    parsed = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  if (cookiesMatch) {
    const sessionId = decodeURIComponent(cookiesMatch[1]);
    if (sessionId === 'dead') {
      return Promise.resolve(jsonResponse({ ok: false, error: 'live session not found' }, 404));
    }
    if (method === 'GET') {
      return Promise.resolve(jsonResponse({ ok: true, sessionId, cookies: HARVESTED }));
    }
    if (method === 'POST') {
      const cookies = Array.isArray(parsed.cookies) ? parsed.cookies : [];
      return Promise.resolve(jsonResponse({ ok: true, sessionId, applied: cookies.length, skipped: 0 }));
    }
  }
  if (siteCookiesMatch) {
    if (method === 'GET') {
      return Promise.resolve(jsonResponse({ ok: true, stored: 2, domains: ['.facebook.com', 'shop.example'] }));
    }
    if (method === 'POST') {
      return Promise.resolve(jsonResponse({ ok: true, stored: 2, domains: ['.facebook.com', 'shop.example'] }));
    }
    if (method === 'DELETE') {
      return Promise.resolve(jsonResponse({ ok: true, cleared: true, stored: 0 }));
    }
  }
  if (resumeMatch && method === 'POST') {
    resumeCalls += 1;
    lastResumeBody = parsed;
    return Promise.resolve(jsonResponse({ ok: true, status: 'running' }));
  }
  return Promise.resolve(new Response('not found (test stub)', { status: 404 }));
};

// ---------------------------------------------------------------------------
// getLiveSessionCookies / setLiveSessionCookies
// ---------------------------------------------------------------------------
await check('getLiveSessionCookies: harvests + normalises, drops nameless entries', async () => {
  const cookies = await getLiveSessionCookies('s1');
  assert.strictEqual(cookies.length, 2, `two valid cookies must survive, got ${String(cookies.length)}`);
  assert.strictEqual(cookies[0].name, 'c_user');
  assert.strictEqual(cookies[0].value, '123');
  assert.strictEqual(cookies[0].domain, '.facebook.com');
  assert.strictEqual(cookies[0].expires, 1896456000);
  assert.strictEqual(cookies[1].name, 'sess');
  assert.strictEqual(cookies[1].domain, 'shop.example');
});

await check('getLiveSessionCookies: dead session throws', async () => {
  let caught: unknown = null;
  try {
    await getLiveSessionCookies('dead');
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error && /404/.test(caught.message), `a dead session must throw with the worker status, got: ${caught instanceof Error ? caught.message : 'no error'}`);
});

await check('getLiveSessionCookies: empty session id throws before any fetch', async () => {
  let caught: unknown = null;
  try {
    await getLiveSessionCookies('');
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error && /needs a session id/.test(caught.message), 'an empty session id must throw');
});

await check('setLiveSessionCookies: posts the array, returns applied/skipped', async () => {
  const result = await setLiveSessionCookies('s1', [
    { name: 'a', value: '1', domain: 'example.com' },
    { name: 'b', value: '2' },
  ]);
  assert.deepStrictEqual(result, { applied: 2, skipped: 0 });
});

await check('setLiveSessionCookies: empty array throws before any fetch', async () => {
  let caught: unknown = null;
  try {
    await setLiveSessionCookies('s1', []);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error && /at least one cookie/.test(caught.message), 'an empty cookie array must throw');
});

// ---------------------------------------------------------------------------
// All-sites cookie import (site-cookies store)
// ---------------------------------------------------------------------------
await check('getSiteCookiesStatus: counts/domains, never values', async () => {
  const status = await getSiteCookiesStatus();
  assert.strictEqual(status.stored, true);
  assert.strictEqual(status.count, 2);
  assert.deepStrictEqual(status.domains, ['.facebook.com', 'shop.example']);
});

await check('importSiteCookies: a non-Google domain is kept (all-sites, not Google-only)', async () => {
  const status = await importSiteCookies('.facebook.com\tTRUE\t/\tTRUE\t1896456000\tc_user\t123\n');
  assert.strictEqual(status.stored, true);
  assert.strictEqual(status.count, 2);
  assert.ok(status.domains.includes('.facebook.com'), 'facebook.com must survive an all-sites import');
  assert.ok(status.domains.includes('shop.example'), 'shop.example must survive an all-sites import');
});

await check('importSiteCookies: empty text throws before any fetch', async () => {
  let caught: unknown = null;
  try {
    await importSiteCookies('   ');
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error && /cookies.txt/.test(caught.message), 'empty import text must throw');
});

await check('clearSiteCookies: returns cleared + no mirror failure (no secondary configured)', async () => {
  assert.deepStrictEqual(await clearSiteCookies(), { cleared: true, secondaryMirrorFailed: false });
});

// ---------------------------------------------------------------------------
// Tool definition + CORE_TOOL_NAMES (no new tools in Phase 4; 100 after Phase 6 + precise-edit tools)
// ---------------------------------------------------------------------------
await check('browse_resume: gains an optional sessionId param; CORE is 100 (Phase 6 added three tools after Phase 4; four precise-edit tools later)', () => {
  const tool = nexusTools.find((t) => t.name === 'browse_resume');
  assert.ok(tool, 'nexusTools must define browse_resume');
  const props = tool.parameters?.properties as Record<string, unknown> | undefined;
  assert.ok(props && 'jobId' in props, 'browse_resume must keep jobId');
  assert.ok('sessionId' in props, 'browse_resume must accept sessionId (the solved tab)');
  assert.ok(Array.isArray(tool.parameters?.required) && tool.parameters.required.includes('jobId'), 'jobId must stay required');
  assert.ok(!tool.parameters.required.includes('sessionId'), 'sessionId must stay optional');
  assert.ok(typeof tool.description === 'string' && /harvest/i.test(tool.description), 'the description must say it harvests the tab\'s cookies');
  assert.strictEqual(CORE_TOOL_NAMES.size, 102, `CORE_TOOL_NAMES must be 102, got ${String(CORE_TOOL_NAMES.size)}`);
});

// ---------------------------------------------------------------------------
// executeNexusTool browse_resume — the resume actually carries cookies
// ---------------------------------------------------------------------------
// R2 M-2: browse_resume enforces ownership against the pairing-stamped
// browse-job registry and fails closed on unknown ids — so these
// harvest checks register their jobs first (legacy jobs, no pairing,
// on the stub worker — as a browse_job call would have created them).
// The registry file goes to tmp so these tests never touch the real
// data/browse-jobs.json.
setBrowseJobsFileForTests(path.join(tmpdir(), `signin-browse-jobs-${String(process.pid)}.json`));
resetBrowseJobsForTests();
for (const id of ['job-1', 'job-2', 'job-3', 'job-4']) {
  await recordBrowseJob(id, null, 'http://127.0.0.1:1');
}

function resumeCtx(): { liveSessions: { id: string; url?: string }[]; liveSessionId: string; liveSessionUrl: string } {
  return {
    liveSessions: [{ id: 's1', url: 'https://shop.example/checkout' }],
    liveSessionId: 's1',
    liveSessionUrl: 'https://shop.example/checkout',
  };
}

await check('browse_resume with sessionId: resume POST carries the harvested cookies, not []', async () => {
  resumeCalls = 0;
  lastResumeBody = null;
  const result = await executeNexusTool('browse_resume', { jobId: 'job-1', sessionId: 's1' }, resumeCtx());
  assert.strictEqual(result.error, undefined, `browse_resume must not error, got: ${String(result.error)}`);
  assert.strictEqual(result.success, true);
  assert.strictEqual(resumeCalls, 1, 'the job resume must be called exactly once');
  const cookies = (lastResumeBody as Record<string, unknown> | null)?.cookies as Array<Record<string, unknown>> | undefined;
  assert.ok(Array.isArray(cookies), 'the resume body must carry a cookies array');
  assert.strictEqual(cookies.length, 2, `the resume must carry the 2 harvested cookies, got ${String(cookies.length)}`);
  assert.strictEqual(cookies[0].name, 'c_user');
  assert.ok(typeof result.message === 'string' && /2 harvested cookie/.test(result.message), `the message must name the carried cookies, got: ${String(result.message)}`);
});

await check('browse_resume without sessionId: harvests from the active live tab', async () => {
  resumeCalls = 0;
  lastResumeBody = null;
  const result = await executeNexusTool('browse_resume', { jobId: 'job-2' }, resumeCtx());
  assert.strictEqual(result.error, undefined, `browse_resume must not error, got: ${String(result.error)}`);
  assert.strictEqual(resumeCalls, 1);
  const cookies = (lastResumeBody as Record<string, unknown> | null)?.cookies as Array<unknown> | undefined;
  assert.ok(Array.isArray(cookies) && cookies.length === 2, 'the active tab\'s cookies must be carried');
});

await check('browse_resume with no live tab: resumes with [] and says so', async () => {
  resumeCalls = 0;
  lastResumeBody = null;
  const result = await executeNexusTool('browse_resume', { jobId: 'job-3' }, { liveSessions: [] });
  assert.strictEqual(result.error, undefined, `browse_resume must not error, got: ${String(result.error)}`);
  assert.strictEqual(resumeCalls, 1);
  assert.deepStrictEqual((lastResumeBody as Record<string, unknown> | null)?.cookies, [], 'with no live tab the resume carries no cookies');
  assert.ok(typeof result.message === 'string' && /No live tab was open/.test(result.message), `the message must say no tab was open, got: ${String(result.message)}`);
});

await check('browse_resume with a dead session: errors and never resumes', async () => {
  resumeCalls = 0;
  lastResumeBody = null;
  const result = await executeNexusTool('browse_resume', { jobId: 'job-4', sessionId: 'dead' }, resumeCtx());
  assert.strictEqual(resumeCalls, 0, 'a dead session must not resume the job with nothing');
  assert.ok(typeof result.error === 'string' && /Could not read the solved tab/.test(result.error), `the error must name the failed harvest, got: ${String(result.error)}`);
});

// ---------------------------------------------------------------------------
// Static wiring checks
// ---------------------------------------------------------------------------
const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');

await check('server.ts: per-session cookie proxy + site-cookies routes exist, S18-H8 guarded', () => {
  const src = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
  const routes = [
    "app.get('/api/browser/live/:sessionId/cookies'",
    "app.post('/api/browser/live/:sessionId/cookies'",
    "app.get('/api/browser/live/site-cookies'",
    "app.post('/api/browser/live/site-cookies'",
    "app.delete('/api/browser/live/site-cookies'",
  ];
  for (const route of routes) {
    assert.ok(src.includes(route), `missing route: ${route}`);
  }
  for (const helper of ['getLiveSessionCookies', 'setLiveSessionCookies', 'getSiteCookiesStatus', 'importSiteCookies', 'clearSiteCookies']) {
    assert.ok(src.includes(helper), `server.ts must use ${helper}`);
  }
  // S18-H8: both per-session routes must refuse a foreign pairing's
  // session before touching the worker — slice each handler out of
  // server.ts and assert the owner check sits inside it.
  const guards: [string, string][] = [
    ["app.get('/api/browser/live/:sessionId/cookies'", "app.post('/api/browser/live/:sessionId/cookies'"],
    // R1 M2: end at the NEXT route (popups), not at the SSE comment —
    // the old end marker let the slice span the popups / permissions /
    // polish / stream handlers.
    ["app.post('/api/browser/live/:sessionId/cookies'", "app.get('/api/browser/live/popups'"],
  ];
  for (const [start, end] of guards) {
    const from = src.indexOf(start);
    const to = src.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `cannot slice the ${start} handler`);
    const handler = src.slice(from, to);
    assert.ok(handler.includes('canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))'), `${start} must check the session owner (S18-H8)`);
    assert.ok(handler.includes('অন্য ব্রাউজারের'), `${start} must refuse a foreign session with 403`);
  }
});

await check('panel: renders both the Google and the all-sites cookie imports', () => {
  const panel = readFileSync(path.join(repoRoot, 'src', 'components', 'LiveBrowserPanel.tsx'), 'utf8');
  assert.ok(panel.includes('SiteCookieImport'), 'LiveBrowserPanel must render SiteCookieImport');
  assert.ok(panel.includes('<GoogleCookieImport />'), 'LiveBrowserPanel must keep GoogleCookieImport');
  const comp = readFileSync(path.join(repoRoot, 'src', 'components', 'GoogleCookieImport.tsx'), 'utf8');
  assert.ok(comp.includes("endpoint=\"/api/browser/live/site-cookies\""), 'the all-sites section must hit the site-cookies endpoint');
  assert.ok(comp.includes("endpoint=\"/api/browser/live/google-cookies\""), 'the Google section must keep its endpoint');
  assert.ok(comp.includes('text-sky-400'), 'the all-sites row must be visually distinct from the Google row');
});

await check('matrix + pause message: resume harvests the solved tab\'s cookies', () => {
  const instruction = getNexusSystemInstruction('general');
  assert.ok(instruction.includes('harvests that tab\'s cookies so the job resumes signed in'), 'the matrix must say resume harvests the tab\'s cookies');
  assert.ok(!instruction.includes('does not carry cookies over'), 'the matrix must no longer say resume carries nothing over');
  assert.ok(instruction.includes('102 core tools'), 'the matrix must still say 102 core tools');
  const tools = readFileSync(path.join(repoRoot, 'server', 'agent', 'nexusTools.ts'), 'utf8');
  assert.ok(tools.includes('harvests that tab\'s cookies, so the job resumes signed in'), 'the browse_job pause message must tell the agent resume harvests the tab');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
