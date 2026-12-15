// Live Browser: desktop/mobile device mode (viewport + UA + touch),
// popup/login-window origin fence, third-party cookie toggle
// (default off/safe).
//
// Run: npx tsx server/agent/__tests__/test-browser-device-cookies.ts
// No live worker needed: global fetch is stubbed for the worker's
// /api/live/:id/action + /popups endpoints. A "new-worker" session
// echoes deviceMode/userAgentApplied; an "old-worker" session
// applies the size only, and uaApplied must say so honestly.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests-only';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const {
  liveSetDeviceMode,
  liveSetThirdPartyCookies,
  deviceModePreset,
  DESKTOP_USER_AGENT,
  MOBILE_USER_AGENT,
  validateLiveAction,
  popupUrlAllowed,
  isLoginPopupUrl,
  listLivePopups,
} = await import('../browserWorker.ts');

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const sentActions: Array<Record<string, unknown>> = [];
globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  const popupsMatch = url.match(/\/api\/live\/([^/]+)\/popups$/);
  if (popupsMatch && method === 'GET') {
    return Promise.resolve(jsonResponse({
      ok: true,
      popups: [
        { sessionId: 'pop-login', url: 'https://accounts.google.com/o/oauth2/auth?client_id=x', title: 'Sign in' },
        { sessionId: 'pop-file', url: 'file:///etc/passwd', title: 'x' },
        { sessionId: 'pop-private', url: 'http://169.254.169.254/latest/meta-data/', title: 'x' },
        { sessionId: 'pop-creds', url: 'https://user:pass@example.com/', title: 'x' },
        { sessionId: 'pop-blank', url: 'about:blank', title: '' },
      ],
    }));
  }
  const actionMatch = url.match(/\/api\/live\/([^/]+)\/action$/);
  if (actionMatch && method === 'POST') {
    const sessionId = decodeURIComponent(actionMatch[1]);
    sentActions.push({ sessionId, ...parsed });
    if (parsed.action === 'viewport') {
      const base = { ok: true, sessionId, width: parsed.width, height: parsed.height };
      if (sessionId === 'new-worker') {
        return Promise.resolve(jsonResponse({ ...base, deviceMode: parsed.mode, userAgentApplied: true }));
      }
      return Promise.resolve(jsonResponse(base)); // old worker: size only
    }
    if (parsed.action === 'third-party-cookies') {
      if (sessionId === 'old-worker') {
        return Promise.resolve(jsonResponse({ ok: true, sessionId })); // no echo
      }
      return Promise.resolve(jsonResponse({ ok: true, sessionId, thirdPartyCookiesEnabled: parsed.enabled === true }));
    }
    return Promise.resolve(jsonResponse({ ok: true, sessionId }));
  }
  return Promise.resolve(jsonResponse({ error: `unexpected fetch: ${method} ${url}` }, 404));
};

// --- device mode presets ---
await check('deviceModePreset: desktop/mobile UA + viewport + touch', () => {
  const d = deviceModePreset('desktop');
  assert.strictEqual(d.width, 1366);
  assert.strictEqual(d.userAgent, DESKTOP_USER_AGENT);
  assert.ok(!/Mobile/.test(d.userAgent));
  assert.strictEqual(d.isMobile, false);
  const m = deviceModePreset('mobile');
  assert.strictEqual(m.width, 360);
  assert.strictEqual(m.userAgent, MOBILE_USER_AGENT);
  assert.ok(/Mobile/.test(m.userAgent));
  assert.strictEqual(m.hasTouch, true);
});

await check('liveSetDeviceMode: sends server-chosen UA, uaApplied true on new worker', async () => {
  sentActions.length = 0;
  const applied = await liveSetDeviceMode('new-worker', 'mobile');
  assert.deepStrictEqual(applied, { mode: 'mobile', width: 360, height: 800, uaApplied: true });
  const sent = sentActions[0];
  assert.strictEqual(sent.action, 'viewport');
  assert.strictEqual(sent.mode, 'mobile');
  assert.strictEqual(sent.userAgent, MOBILE_USER_AGENT);
  assert.strictEqual(sent.isMobile, true);
  assert.strictEqual(sent.hasTouch, true);
});

await check('liveSetDeviceMode: old worker size-only is honest (uaApplied false)', async () => {
  const applied = await liveSetDeviceMode('old-worker', 'desktop');
  assert.strictEqual(applied.mode, 'desktop');
  assert.strictEqual(applied.width, 1366);
  assert.strictEqual(applied.uaApplied, false);
});

await check('liveSetDeviceMode: bad mode throws before fetch', async () => {
  sentActions.length = 0;
  await assert.rejects(
    () => liveSetDeviceMode('new-worker', 'tablet' as never),
    /must be "desktop" or "mobile"/,
  );
  assert.strictEqual(sentActions.length, 0);
});

// --- action allowlist fences ---
await check('validateLiveAction: viewport mode enum, client UA stripped', () => {
  const ok = validateLiveAction('viewport', { width: 360, height: 800, mode: 'mobile', userAgent: 'evil-ua', isMobile: true });
  assert.ok('payload' in ok);
  if ('payload' in ok) {
    assert.strictEqual(ok.payload.mode, 'mobile');
    assert.strictEqual(ok.payload.userAgent, undefined, 'caller UA must never reach the worker');
    assert.strictEqual(ok.payload.isMobile, undefined);
  }
  const bad = validateLiveAction('viewport', { width: 360, height: 800, mode: 'tablet' });
  assert.ok('error' in bad);
});

await check('validateLiveAction: third-party-cookies needs boolean enabled', () => {
  const ok = validateLiveAction('third-party-cookies', { enabled: true, extra: 'x' });
  assert.ok('payload' in ok && ok.payload.enabled === true && ok.payload.extra === undefined);
  const bad = validateLiveAction('third-party-cookies', { enabled: 'yes' });
  assert.ok('error' in bad);
});

// --- third-party cookies ---
await check('liveSetThirdPartyCookies: returns worker-echoed state', async () => {
  assert.deepStrictEqual(await liveSetThirdPartyCookies('new-worker', true), { enabled: true });
  assert.deepStrictEqual(await liveSetThirdPartyCookies('new-worker', false), { enabled: false });
});

await check('liveSetThirdPartyCookies: no echo = honest failure, stays off', async () => {
  await assert.rejects(
    () => liveSetThirdPartyCookies('old-worker', true),
    /did not return the applied third-party cookie state/,
  );
});

// --- popup origin fence + login detection ---
await check('popupUrlAllowed: public http(s) only, no creds/private/localhost', () => {
  assert.strictEqual(popupUrlAllowed('https://accounts.google.com/o/oauth2/auth'), true);
  assert.strictEqual(popupUrlAllowed('about:blank'), true);
  assert.strictEqual(popupUrlAllowed(''), true);
  assert.strictEqual(popupUrlAllowed('file:///etc/passwd'), false);
  assert.strictEqual(popupUrlAllowed('javascript:alert(1)'), false);
  assert.strictEqual(popupUrlAllowed('data:text/html,x'), false);
  assert.strictEqual(popupUrlAllowed('http://127.0.0.1:8080/admin'), false);
  assert.strictEqual(popupUrlAllowed('http://169.254.169.254/'), false);
  assert.strictEqual(popupUrlAllowed('http://[::1]/'), false);
  assert.strictEqual(popupUrlAllowed('https://localhost.evil.example/'), true);
  assert.strictEqual(popupUrlAllowed('https://foo.localhost/'), false);
  assert.strictEqual(popupUrlAllowed('https://user:pass@example.com/'), false);
  assert.strictEqual(popupUrlAllowed('https://example.com:8443/'), false);
  assert.strictEqual(popupUrlAllowed('not a url'), false);
});

await check('isLoginPopupUrl: OAuth/sign-in hosts and paths', () => {
  assert.strictEqual(isLoginPopupUrl('https://accounts.google.com/o/oauth2/auth'), true);
  assert.strictEqual(isLoginPopupUrl('https://github.com/login/oauth/authorize'), true);
  assert.strictEqual(isLoginPopupUrl('https://example.com/sign-in'), true);
  assert.strictEqual(isLoginPopupUrl('https://example.com/products'), false);
  assert.strictEqual(isLoginPopupUrl('about:blank'), false);
});

await check('listLivePopups: fence drops file/private/credential popups, flags login', async () => {
  const popups = await listLivePopups('opener-1');
  assert.deepStrictEqual(popups.map((p) => p.sessionId), ['pop-login', 'pop-blank']);
  assert.strictEqual(popups[0].isLogin, true);
  assert.strictEqual(popups[1].isLogin, undefined);
});

// --- static wiring: routes owner-checked, panel toggles default off ---
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
await check('server.ts: third-party-cookies route exists with owner check', () => {
  const src = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
  const at = src.indexOf("app.post('/api/browser/live/third-party-cookies'");
  assert.ok(at >= 0, 'route must exist');
  const handler = src.slice(at, at + 1600);
  assert.ok(handler.includes('canAccessLiveSession'), 'route must owner-check the session');
  assert.ok(handler.includes("typeof enabled !== 'boolean'"), 'route must require boolean enabled');
  assert.ok(src.includes('liveSetDeviceMode(sessionId, deviceMode)'), 'viewport preset must switch device mode');
});

await check('panel: cookie toggle default off, desktop/mobile mode, login window label', () => {
  const src = readFileSync(path.join(repoRoot, 'src', 'components', 'LiveBrowserPanel.tsx'), 'utf8');
  assert.ok(src.includes('useState<Record<string, boolean>>({})'), 'per-tab toggles start empty = off');
  assert.ok(src.includes("postLive('third-party-cookies'"), 'panel posts the toggle');
  assert.ok(src.includes('Third-party cookies off (safe)'), 'default-off wording');
  assert.ok(src.includes('Desktop mode (1366px)'), 'desktop mode toggle');
  assert.ok(src.includes('Login window'), 'login popup label');
  assert.ok(src.includes('uaApplied'), 'panel reports UA honestly');
});

if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
