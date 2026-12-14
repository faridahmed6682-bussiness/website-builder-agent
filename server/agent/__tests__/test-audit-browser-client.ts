// Full-code audit Phase 2 — browser + client fixes (BRW/CLI).
//
// Run: npx tsx server/agent/__tests__/test-audit-browser-client.ts
// Exit 0 on pass, non-zero on failure.
//
// No live network/worker: global fetch is stubbed for the LLM endpoint
// (FREE_LLM_API_URL), page fetches (fetchText), the worker screenshot
// endpoint and the worker's live endpoints (/history, /action, /input,
// /snapshot).
//
// Cases:
//   BRW-M1 — ref click whose snapshot fetch fails falls back to the
//     given coordinates instead of failing outright.
//   BRW-M3 — browser_type with a stale ref re-snapshots and falls back
//     to the focused field; a still-present ref is retried.
//   BRW-L3 — browser_viewport with only width (or only height) errors
//     instead of silently applying desktop.
//   BRW-L1 — describeLiveView throws on an empty first reply (contract:
//     "Throws when no model answers") so callers fall back to page text.
//   BRW-M6 — isLoginPage recognises /signup, /register, /challenge,
//     /otp, /verify, /reset-password URLs and "create account" /
//     "two-step verification" / "verification code" text.
//   BRW-L7 — browse_vision answers from page text only on a strict
//     majority of the question's words; one shared word goes to vision.
//   BRW-L6 — fetchText refuses a >2 MB page (Content-Length) instead of
//     buffering it; browse_vision then falls through to vision.
//   CLI-M3 — prepareSandpackConfig treats App.tsx as a component, not
//     an entry: an App-only project gets the synthetic createRoot mount.
//   Static (source) — BRW-M5 (per-owner serialisation), BRW-L2 (frame
//     cap), BRW-M6 (orchestrator passes page text), CLI-H1, CLI-H2,
//     CLI-M1, CLI-M2 (server + client), CLI-M4, CLI-M5, CLI-M6,
//     CLI-L1, CLI-L2, CLI-L3.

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

process.env.SERVER_AUTH_TOKEN = 'test-only-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = 'http://worker.test';
process.env.BROWSER_WORKER_KEY = 'test-worker-key';
process.env.BROWSER_WORKER_URL2 = '';
process.env.FREE_LLM_API_URL = 'http://llm.test';
process.env.FREE_LLM_API_KEY = 'test-only-key';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const { isLoginPage, describeLiveView, BROWSER_VISION_SEED } = await import('../vision.ts');
const { CHEAP_SEED } = await import('../llmClient.ts');
const { setCatalogIdsForTests } = await import('../modelChain.ts');
const { executeNexusTool } = await import('../nexusTools.ts');
const { resetLiveSessionOwnersForTests } = await import('../browserWorker.ts');
// Pass3 C03-M2/H4: 'legacy'/null pairing is no longer internal/owner
// proof, so browse_vision's external-LLM path (the llm.test stub)
// only runs for a registered owner pairing — register one in a temp
// registry (never the real data/pairings.json).
const { registerPairing, setPairingRegistryFileForTests } = await import('../pairingRegistry.ts');
const { tmpdir } = await import('node:os');
setPairingRegistryFileForTests(path.join(tmpdir(), `audit-browser-pairings-${String(process.pid)}.json`));
const OWNER_PAIRING = 'aa'.repeat(16);
registerPairing(OWNER_PAIRING); // first registration claims owner
const { prepareSandpackConfig } = await import('../../../src/components/SandpackPreview.tsx');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readSrc = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf8');
const nexusToolsSrc = readSrc('server/agent/nexusTools.ts');
const browserWorkerSrc = readSrc('server/agent/browserWorker.ts');
const orchestratorSrc = readSrc('server/agent/apiOrchestrator.ts');
const appSrc = readSrc('src/App.tsx');
const coderViewSrc = readSrc('src/components/GoogleAIStudioCoderView.tsx');
const geminiSrc = readSrc('src/lib/gemini.ts');
const accordionSrc = readSrc('src/components/ActionHistoryAccordion.tsx');
const explorerSrc = readSrc('src/components/ArtifactsExplorer.tsx');
const sandpackSrc = readSrc('src/components/SandpackPreview.tsx');

// Seed the live catalog so the vision chain resolves to real (free)
// models instead of collapsing to the auto: floor.
setCatalogIdsForTests([...new Set([...CHEAP_SEED, ...BROWSER_VISION_SEED])]);

// ---------------------------------------------------------------------------
// Fetch stub — LLM, pages, screenshot, worker live endpoints
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

let llmCalls = 0;
let llmReplies: string[] = [];
let screenshotCalls = 0;
let currentUrl = 'https://a.example/page';
let pageText = 'Welcome to A page';
let actionCalls: Array<Record<string, unknown>> = [];
let inputCalls: Array<Record<string, unknown>> = [];
let refClickFails = false;
let refTypeFails = false;
let refTypeAttempts = 0;
let snapshotFails = false;
let snapshotAria = '';
let hugePage = false;

const COLOR_HTML = '<html><body><h1>Shop</h1><p>Footer mentions color once.</p></body></html>';
const BANNER_HTML = '<html><body><h1>Shop</h1><p>What color is the banner? The banner is blue.</p></body></html>';

globalThis.fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  if (url.startsWith('http://llm.test/chat/completions')) {
    llmCalls += 1;
    const reply = llmReplies.length > 0 ? (llmReplies.shift() as string) : 'A plain page with a heading.';
    return Promise.resolve(jsonResponse({ choices: [{ message: { content: reply } }] }));
  }
  if (url.startsWith('http://worker.test/api/screenshot')) {
    screenshotCalls += 1;
    return Promise.resolve(jsonResponse({ jpegBase64: 'aGVsbG8=' }));
  }
  const historyMatch = url.match(/\/api\/live\/([^/]+)\/history$/);
  const actionMatch = url.match(/\/api\/live\/([^/]+)\/action$/);
  const inputMatch = url.match(/\/api\/live\/([^/]+)\/input$/);
  const snapshotMatch = url.match(/\/api\/live\/([^/]+)\/snapshot$/);
  if (historyMatch && method === 'GET') {
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl, canGoBack: false, canGoForward: false }));
  }
  if (snapshotMatch && method === 'GET') {
    if (snapshotFails) return Promise.resolve(jsonResponse({ ok: false, error: 'no snapshot route' }, 404));
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl, ariaSnapshot: snapshotAria }));
  }
  if (actionMatch && method === 'POST') {
    actionCalls.push(parsed);
    if (parsed.action === 'evaluate') {
      return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', result: pageText }));
    }
    if (parsed.action === 'click' && parsed.ref && refClickFails) {
      return Promise.resolve(jsonResponse({ ok: false, error: 'ref not found' }, 500));
    }
    if (parsed.action === 'type' && parsed.ref && refTypeFails) {
      // Fail only the first attempt — the retry must then succeed.
      refTypeAttempts += 1;
      if (refTypeAttempts === 1) {
        return Promise.resolve(jsonResponse({ ok: false, error: 'ref not found' }, 500));
      }
    }
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl }));
  }
  if (inputMatch && method === 'POST') {
    inputCalls.push(parsed);
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: currentUrl }));
  }
  if (url === 'https://color.example/page') {
    return Promise.resolve(new Response(COLOR_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } }));
  }
  if (url === 'https://banner.example/page') {
    return Promise.resolve(new Response(BANNER_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } }));
  }
  if (url === 'https://huge.example/page') {
    // Body answers the question from text (all question words present),
    // but lies about size via Content-Length — without the cap this
    // would be answered from text; with it, vision is used instead.
    return Promise.resolve(new Response(BANNER_HTML, {
      status: 200,
      headers: { 'Content-Type': 'text/html', 'Content-Length': hugePage ? '3000000' : String(BANNER_HTML.length) },
    }));
  }
  return Promise.resolve(new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } }));
};

function resetAll(): void {
  llmCalls = 0;
  llmReplies = [];
  screenshotCalls = 0;
  currentUrl = 'https://a.example/page';
  pageText = 'Welcome to A page';
  actionCalls = [];
  inputCalls = [];
  refClickFails = false;
  refTypeFails = false;
  refTypeAttempts = 0;
  snapshotFails = false;
  snapshotAria = '';
  hugePage = false;
}

function liveCtx(): { liveSessions: { id: string; url?: string }[]; liveSessionId: string; liveSessionUrl: string; pairingId: null } {
  resetLiveSessionOwnersForTests();
  return {
    liveSessions: [{ id: 's1', url: 'https://a.example/page' }],
    liveSessionId: 's1',
    liveSessionUrl: 'https://a.example/page',
    pairingId: null,
  };
}

// browse_vision spends the vision LLM: run it as the owner pairing
// (C03: a null/legacy pairing may not spend env/external keys).
function ownerCtx(): { liveSessions: { id: string; url?: string }[]; liveSessionId: string; liveSessionUrl: string; pairingId: string } {
  return { ...liveCtx(), pairingId: OWNER_PAIRING };
}

// ---------------------------------------------------------------------------
// BRW-M1 — ref click + snapshot failure falls back to coordinates
// ---------------------------------------------------------------------------
await check('BRW-M1: ref click with a failing snapshot falls back to coordinates', async () => {
  resetAll();
  refClickFails = true;
  snapshotFails = true;
  snapshotAria = '';
  const result = await executeNexusTool('browser_click', { ref: 'e5', x: 120, y: 240 }, liveCtx());
  assert.ok(!result.error, `coords fallback must succeed, got: ${JSON.stringify(result)}`);
  // liveInput normalises a click to the worker shape {type:'mouse',
  // kind:'click', x, y} — assert on that shape.
  assert.ok(inputCalls.some((c) => c.kind === 'click' && c.x === 120 && c.y === 240), 'the fallback must click the given coordinates');
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(message.includes('fell back to coordinates'), `message must name the fallback, got: ${message}`);
});

await check('BRW-M1: ref click with a failing snapshot and no coordinates fails plainly', async () => {
  resetAll();
  refClickFails = true;
  snapshotFails = true;
  const result = await executeNexusTool('browser_click', { ref: 'e5' }, liveCtx());
  assert.ok(result.error, 'without coordinates there is nothing to fall back to');
  assert.ok(result.error.includes('no snapshot'), `error must say the snapshot is unavailable, got: ${result.error}`);
});

// ---------------------------------------------------------------------------
// BRW-M3 — browser_type stale-ref recovery
// ---------------------------------------------------------------------------
await check('BRW-M3: stale ref type falls back to the focused field', async () => {
  resetAll();
  refTypeFails = true;
  snapshotAria = 'button "Search" [ref=e9]';
  const result = await executeNexusTool('browser_type', { ref: 'e5', text: 'hello' }, liveCtx());
  assert.ok(!result.error, `focused-field fallback must succeed, got: ${JSON.stringify(result)}`);
  assert.ok(inputCalls.some((c) => c.type === 'type' && c.text === 'hello'), 'the fallback must type into the focused field');
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(message.includes('focused field'), `message must name the fallback, got: ${message}`);
});

await check('BRW-M3: still-present ref type is retried, not fallen back', async () => {
  resetAll();
  refTypeFails = true;
  snapshotAria = 'textbox "Search" [ref=e5]';
  const result = await executeNexusTool('browser_type', { ref: 'e5', text: 'hello' }, liveCtx());
  assert.ok(!result.error, `retry must succeed, got: ${JSON.stringify(result)}`);
  assert.strictEqual(inputCalls.length, 0, 'a present ref must be retried via /action, never typed into the focused field');
  assert.strictEqual(actionCalls.filter((c) => c.action === 'type' && c.ref === 'e5').length, 2, 'the ref type must be attempted twice');
});

// ---------------------------------------------------------------------------
// BRW-L3 — browser_viewport half-specified size errors
// ---------------------------------------------------------------------------
await check('BRW-L3: viewport with only width errors instead of falling back to desktop', async () => {
  resetAll();
  const result = await executeNexusTool('browser_viewport', { width: 360 }, liveCtx());
  assert.ok(result.error, 'a half-specified viewport must error');
  assert.ok(result.error.includes('width and height together'), `error must ask for both, got: ${result.error}`);
  const result2 = await executeNexusTool('browser_viewport', { height: 800 }, liveCtx());
  assert.ok(result2.error, 'height-only must error too');
  assert.strictEqual(actionCalls.length, 0, 'a rejected viewport must never reach the worker');
});

// ---------------------------------------------------------------------------
// BRW-L1 — describeLiveView throws on an empty first reply
// ---------------------------------------------------------------------------
await check('BRW-L1: describeLiveView throws on an empty first reply (callers fall back to page text)', async () => {
  resetAll();
  // Empty on every chain model, in case chatOnce fails over internally.
  llmReplies = ['   ', '   ', '   ', '   ', '   ', '   '];
  await assert.rejects(() => describeLiveView('aGVsbG8=', 'browse the shop'), /empty/, 'an empty vision reply must throw, never return empty text');
});

// ---------------------------------------------------------------------------
// BRW-M6 — isLoginPage extended markers
// ---------------------------------------------------------------------------
await check('BRW-M6: isLoginPage recognises signup/register/challenge/otp/verify/reset URLs and challenge text', () => {
  for (const u of [
    'https://example.com/signup',
    'https://example.com/register',
    'https://example.com/challenge',
    'https://example.com/otp',
    'https://example.com/verify',
    'https://example.com/reset-password',
  ]) {
    assert.strictEqual(isLoginPage(u), true, `${u} must be a login page`);
  }
  assert.strictEqual(isLoginPage('https://example.com/page', 'Create your account to continue.'), true);
  assert.strictEqual(isLoginPage('https://example.com/page', 'Two-step verification is required.'), true);
  assert.strictEqual(isLoginPage('https://example.com/page', 'Enter the verification code we sent you.'), true);
  assert.strictEqual(isLoginPage('https://example.com/page', 'We sell tea and biscuits.'), false);
});

// ---------------------------------------------------------------------------
// BRW-L7 — browse_vision majority rule
// ---------------------------------------------------------------------------
await check('BRW-L7: one shared word does NOT skip vision', async () => {
  resetAll();
  llmReplies = ['The banner is red.'];
  const result = await executeNexusTool('browse_vision', { url: 'https://color.example/page', question: 'what color is banner' }, ownerCtx());
  assert.ok(!result.error, `vision path must succeed, got: ${JSON.stringify(result)}`);
  assert.ok(screenshotCalls > 0, 'a single shared word ("color") must not skip the screenshot');
  assert.ok(llmCalls > 0, 'vision must be called for the genuinely visual question');
});

await check('BRW-L7: a strict majority of question words still answers from text', async () => {
  resetAll();
  const result = await executeNexusTool('browse_vision', { url: 'https://banner.example/page', question: 'what color is banner' }, ownerCtx());
  assert.ok(!result.error, `text path must succeed, got: ${JSON.stringify(result)}`);
  assert.strictEqual(screenshotCalls, 0, 'a majority match must answer from page text with no screenshot');
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(message.includes('Answered from the page text'), `message must say it answered from text, got: ${message}`);
});

// ---------------------------------------------------------------------------
// BRW-L6 — fetchText refuses a >2 MB page
// ---------------------------------------------------------------------------
await check('BRW-L6: browse_vision on a >2 MB page does not answer from its text', async () => {
  resetAll();
  hugePage = true;
  llmReplies = ['The banner is red.'];
  const result = await executeNexusTool('browse_vision', { url: 'https://huge.example/page', question: 'what color is banner' }, ownerCtx());
  assert.ok(!result.error, `vision fallback must succeed, got: ${JSON.stringify(result)}`);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(!message.includes('Answered from the page text'), 'an over-cap page must never be answered from its text');
  assert.ok(screenshotCalls > 0, 'the over-cap page must fall through to vision');
});

// ---------------------------------------------------------------------------
// CLI-M3 — Sandpack entry is never an App file
// ---------------------------------------------------------------------------
await check('CLI-M3: an App-only project gets the synthetic createRoot mount, not App.tsx as entry', () => {
  const cfg = prepareSandpackConfig(
    { '/src/App.tsx': 'export default function App() { return <div>Hi</div>; }' },
    { react: '18.0.0' },
    '/src/App.tsx',
  );
  assert.notStrictEqual(cfg.entry, '/src/App.tsx', 'App.tsx must never be the Sandpack entry');
  assert.strictEqual(cfg.entry, '/index.tsx', 'the synthetic mount entry must be used');
  const mount = cfg.sandpackFiles['/index.tsx']?.code ?? '';
  assert.ok(mount.includes('createRoot'), 'the synthetic entry must mount with createRoot');
  assert.ok(mount.includes('App'), 'the synthetic entry must render App');
});

await check('CLI-M3: a real main.tsx entry is still used verbatim', () => {
  const cfg = prepareSandpackConfig(
    {
      '/src/main.tsx': 'import App from "./App";',
      '/src/App.tsx': 'export default function App() { return <div>Hi</div>; }',
    },
    { react: '18.0.0' },
    '/src/main.tsx',
  );
  assert.strictEqual(cfg.entry, '/src/main.tsx', 'a real entry must not be replaced by the synthetic mount');
});

// ---------------------------------------------------------------------------
// Static — server-side fixes
// ---------------------------------------------------------------------------
await check('static BRW-H3: no Tab+Enter retry and no direct-navigation retry in execBrowserClick', () => {
  const at = nexusToolsSrc.indexOf('async function execBrowserClick');
  const end = nexusToolsSrc.indexOf('async function execBrowserType', at);
  const body = nexusToolsSrc.slice(at, end);
  assert.ok(!body.includes("liveAction(id, 'goto'"), 'the click retry must never navigate directly');
  assert.ok(!body.includes("key: 'Tab'"), 'the click retry must never press Tab');
  assert.ok(body.includes('retried the same'), 'the retry must be the same click, re-resolved');
  assert.ok(body.includes('waitForClickSettle'), 'BRW-M2: the after-state must settle first');
});

await check('static BRW-M5: start/adopt are serialised per owner', () => {
  assert.ok(browserWorkerSrc.includes('runSerializedByOwner'), 'a per-owner serialiser must exist');
  assert.ok(browserWorkerSrc.includes('startLiveSessionInner'), 'start must run through the serialised inner function');
  assert.ok(browserWorkerSrc.includes('adoptLiveSessionInner'), 'adopt must run through the serialised inner function');
  assert.ok(browserWorkerSrc.includes("runSerializedByOwner(ownerKey || 'legacy'"), 'both entry points must serialise on the owner key');
});

await check('static BRW-L2: getLiveFrame passes a byte cap', () => {
  assert.ok(browserWorkerSrc.includes('MAX_LIVE_FRAME_BYTES'), 'a frame cap constant must exist');
  assert.ok(browserWorkerSrc.includes('MAX_LIVE_FRAME_BYTES)'), 'getLiveFrame must pass the cap to the binary fetch');
});

await check('static BRW-M6: orchestrator passes live page text into isLoginPage', () => {
  assert.ok(orchestratorSrc.includes('prefetchedPageText'), 'the post-action loop must prefetch page text for login detection');
  assert.ok(orchestratorSrc.includes('prefetchedOpenText'), 'the browser-open loop must prefetch page text for login detection');
  assert.ok(orchestratorSrc.includes("isLoginPage(execCtx.liveSessionUrl || '', page.text)"), 'the post-action loop must pass page text');
  assert.ok(orchestratorSrc.includes("isLoginPage(browserWork.url, page.text)"), 'the browser-open loop must pass page text');
});

await check('static CLI-M2 server: both agent loops settle coder done/failed', () => {
  const hits = orchestratorSrc.match(/agent: 'coder', status: '(done|failed)'/g) ?? [];
  assert.ok(hits.length >= 4, `both loops must emit coder done and failed (found ${String(hits.length)})`);
});

// ---------------------------------------------------------------------------
// Static — client-side fixes
// ---------------------------------------------------------------------------
await check('static CLI-H1: Dashboard Open project routes through handleSelectSession', () => {
  const at = appSrc.indexOf('onSelectProject={(sid)');
  assert.ok(at >= 0, 'onSelectProject handler must exist');
  const body = appSrc.slice(at, at + 800);
  assert.ok(body.includes('handleSelectSession(sid)'), 'Open project must load the session fully');
  assert.ok(!body.includes('setCurrentSessionId(sid)'), 'Open project must not switch the session id by itself');
});

await check('static CLI-H2: artifact file-read is guarded by the selection at fetch start + AbortController', () => {
  assert.ok(coderViewSrc.includes('new AbortController()'), 'the file-read fetch must be abortable');
  assert.ok(coderViewSrc.includes('requestedArtifact !== selectedArtifactRef.current'), 'a stale resolution must be ignored');
  assert.ok(coderViewSrc.includes("err.name === 'AbortError'"), 'an aborted fetch must not show a read error');
});

await check('static CLI-M1: async loaders ignore results after a session switch', () => {
  assert.ok(coderViewSrc.includes('sessionId !== currentSessionIdRef.current'), 'loaders must guard on the session at call time');
  assert.ok(appSrc.includes('sessionSelectSeqRef'), 'handleSelectSession must stamp switches so a slow load is dropped');
});

await check('static CLI-M2 client: turn end and Stop settle working team statuses', () => {
  assert.ok(appSrc.includes('settleTeamStatuses'), 'a settle helper must exist');
  // Slice C (2026-12-10, integration fix): handleSend's finally calls
  // finalizeTurnUI, which settles the strip from the recorded outcome
  // (failed OR cancelled settles as failed, a clean finish as done).
  // The old literal settleTeamStatuses(turnFailedRef.current) call is
  // gone — the settle moved inside finalizeTurnUI so it can defer
  // while a re-attach is pending — but the intent is unchanged: turn
  // end settles the strip, and Stop settles it immediately.
  assert.ok(appSrc.includes('finalizeTurnUI(sessionId)'), "handleSend's finally must finalize (which settles the strip)");
  assert.ok(appSrc.includes("settleTeamStatuses(stepsOutcome.kind === 'failed' || stepsOutcome.kind === 'cancelled')"), 'finalizeTurnUI must settle the strip from the turn outcome');
  assert.ok(appSrc.includes('settleTeamStatuses(true)'), 'Stop must settle the strip');
});

await check('static CLI-M4: only the session entry index.html syncs into the preview', () => {
  // Pass3 F1/F7a pin update: entry path is stem-rooted
  // (projectDirStem) to match the server session dir; safe ids are
  // their own stem, so the exact-session scoping is unchanged.
  assert.ok(appSrc.includes("`projects/${projectDirStem(currentSessionId)}/index.html`"), 'the entry path must be exactly this session’s index.html');
  assert.ok(!appSrc.includes("if (filePath.endsWith('/index.html'))"), 'the endsWith hijack must be gone');
});

await check('static CLI-M5: truncated file lists are read and warned about', () => {
  assert.ok(coderViewSrc.includes('truncated: raw.truncated === true'), 'loadProjectFiles must read the truncated flag');
  assert.ok(coderViewSrc.includes('Showing only the first 80 files'), 'Preview/Artifacts must warn when the list is truncated');
});

await check('static CLI-M6: fallback preview never renders the shared /projects/index.html', () => {
  assert.ok(appSrc.includes('CLI-M6'), 'the fallback empty-state fix must be present');
  assert.ok(!appSrc.includes("`/projects/${currentSessionId}/index.html` : '/projects/index.html'"), 'the shared-path fallback must be gone');
  assert.ok(appSrc.includes('setShowCodePreview(false)'), 'New Chat must hide the preview in the fallback branch too');
});

await check('static CLI-L1: SSE handles continuation/rate-limit events and requires done', () => {
  assert.ok(geminiSrc.includes("case 'continuation_available'"), 'continuation_available must have a case');
  assert.ok(geminiSrc.includes("case 'rate_limit_wait'"), 'rate_limit_wait must have a case');
  assert.ok(geminiSrc.includes('sawDone'), 'the stream must track whether done was seen');
  assert.ok(geminiSrc.includes('no done event'), 'a stream ending without done must throw');
});

await check('static CLI-L2: action history covers tool/respond/restart and status-less steps', () => {
  assert.ok(accordionSrc.includes("case 'respond'"), 'respond must have an icon case');
  assert.ok(accordionSrc.includes("case 'restart'"), 'restart must have an icon case');
  assert.ok(accordionSrc.includes("(!step.status && !isLoading)"), 'a status-less step on a finished turn must read as done');
  assert.ok(accordionSrc.includes('runningSteps'), 'the header must show all running steps, not just the first');
});

await check('static CLI-L3: Refresh also refreshes the Active build list', () => {
  assert.ok(explorerSrc.includes('onRefreshProjectFiles'), 'ArtifactsExplorer must accept a project-files refresh callback');
  assert.ok(explorerSrc.includes('onRefreshProjectFiles?.()'), 'Refresh must call it');
  assert.ok(coderViewSrc.includes('onRefreshProjectFiles={() =>'), 'CoderView must pass loadProjectFiles as the callback');
});

await check('static CLI-M3: prepareSandpackConfig falls through on App entries', () => {
  assert.ok(sandpackSrc.includes('APP_CANDIDATES.includes(entry)'), 'an App entry must fall through to the synthetic mount');
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\nFAIL: ${failures.length} of ${checks} checks failed:\n${failures.map((f) => ` - ${f}`).join('\n')}`);
  process.exit(1);
} else {
  console.log(`PASS: ${checks} checks passed (test-audit-browser-client).`);
}
