// Browser-parity Phase 5 — long tasks: per-task drive budget, popups
// routed into tabs, permission prompts surfaced (never auto-decided).
//
// Run: npx tsx server/agent/__tests__/test-browser-longtasks.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for the worker's
// /api/live/:id/action + /input (click / key, carrying popupsOpened +
// pendingPermissions), GET /api/live/:id (adopt verification) and
// GET /api/live/:id/frame (cap probe).
//
// Cases:
//   browserTaskBudget (pure) — defaults are 40 actions / 10 minutes;
//     0 steps allowed; 40 actions spent (reason 'actions'); time spent
//     (reason 'time'); the spent message is a clean stop report (done
//     vs left, no more browser_* calls); progress text is "14/40".
//   listLivePopups / listLivePermissions — map the worker lists, drop
//     entries with no id.
//   decideLivePermission — posts {requestId, allow}, returns
//     allowed/resolved; an empty request id throws before any fetch.
//   getLiveSessionStatus / adoptLiveSession — the popup is verified on
//     the worker and registered under the opener's owner; a foreign
//     opener is refused; a full per-pairing cap is refused with the
//     tab-limit error; livePermissionLabel maps the five types.
//   executeNexusTool browser_click / browser_press_key — a click whose
//     result carries popupsOpened adopts the popup as a new tab and
//     says so (selector path via /action, x/y path via /input); a
//     result carrying pendingPermissions names what the page is waiting
//     for and says the USER answers it.
//   Static — the orchestrator gates on the task budget (no 12-action
//     cap left), browser-work turns get the 44-round budget, live views
//     are 12; server.ts has the four new routes, each owner-checked
//     (S18-H8, sliced); the panel renders popup + permission banners
//     and answers them; the matrix DRIVE BUDGET says 40 actions /
//     10 minutes and the live-browser line names popups + permissions;
//     CORE_TOOL_NAMES is 100 (Phase 6 added three tools after this phase; four precise-edit tools later).
//   /api/agent/browse is NOT added (plan item 2): no Phase 5 item
//     needs a server-side browse entry point — the live-session tools
//     + the per-task budget cover long tasks, and the one-shot
//     /api/browse already exists for fire-and-forget work.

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
  BROWSER_TASK_MAX_ACTIONS,
  BROWSER_TASK_MAX_MS,
  BROWSER_TASK_MAX_ROUNDS,
  BROWSER_TASK_LIVE_VIEW_MAX,
  newBrowserTaskBudget,
  checkBrowserTaskBudget,
  formatBrowserTaskBudgetSpent,
  browserTaskProgressText,
} = await import('../browserTaskBudget.ts');
const {
  listLivePopups,
  listLivePermissions,
  decideLivePermission,
  getLiveSessionStatus,
  adoptLiveSession,
  livePermissionLabel,
  setLiveSessionOwnerForTests,
  resetLiveSessionOwnersForTests,
  canAccessLiveSession,
} = await import('../browserWorker.ts');
const { executeNexusTool } = await import('../nexusTools.ts');
const { CORE_TOOL_NAMES } = await import('../geminiService.ts');
const { getNexusSystemInstruction } = await import('../websiteDeployer.ts');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const serverSrc = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
const orchestratorSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'apiOrchestrator.ts'), 'utf8');
const panelSrc = readFileSync(path.join(repoRoot, 'src', 'components', 'LiveBrowserPanel.tsx'), 'utf8');
const browserWorkerSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'browserWorker.ts'), 'utf8');

// ---------------------------------------------------------------------------
// Fetch stub (worker live endpoints)
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const POPUP_RESULT = {
  ok: true, sessionId: 's1', url: 'https://a.example/page',
  popupsOpened: [{ sessionId: 'popup-1', url: 'https://popup.example/' }],
  pendingPermissions: [{ id: 'perm-1', type: 'geolocation', origin: 'https://a.example' }],
};
const PERM_ONLY_RESULT = {
  ok: true, sessionId: 's1', url: 'https://a.example/page',
  pendingPermissions: [{ id: 'perm-2', type: 'camera+microphone', origin: 'https://a.example' }],
};

globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  let parsed: Record<string, unknown> = {};
  try {
    const bodyText = typeof init?.body === 'string' ? init.body : '{}';
    parsed = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  const actionMatch = url.match(/\/api\/live\/([^/]+)\/action$/);
  const inputMatch = url.match(/\/api\/live\/([^/]+)\/input$/);
  const permsMatch = url.match(/\/api\/live\/([^/]+)\/permissions$/);
  const popupsMatch = url.match(/\/api\/live\/([^/]+)\/popups$/);
  const frameMatch = url.match(/\/api\/live\/([^/]+)\/frame$/);
  const statusMatch = url.match(/\/api\/live\/([^/]+)$/);
  if (actionMatch && method === 'POST') {
    if (parsed.action === 'click') return Promise.resolve(jsonResponse(POPUP_RESULT));
    return Promise.resolve(jsonResponse({ ok: true, sessionId: decodeURIComponent(actionMatch[1]), url: 'https://a.example/page' }));
  }
  if (inputMatch && method === 'POST') {
    // liveInput translates the panel/agent shapes before posting:
    // click -> {type:'mouse', kind:'click'}, key -> {type:'key'}.
    if (parsed.type === 'mouse' && parsed.kind === 'click') return Promise.resolve(jsonResponse(POPUP_RESULT));
    if (parsed.type === 'key') return Promise.resolve(jsonResponse(PERM_ONLY_RESULT));
    return Promise.resolve(jsonResponse({ ok: true, sessionId: decodeURIComponent(inputMatch[1]), url: 'https://a.example/page' }));
  }
  if (permsMatch && method === 'GET') {
    return Promise.resolve(jsonResponse({ ok: true, sessionId: decodeURIComponent(permsMatch[1]), permissions: [{ id: 'perm-1', type: 'geolocation', origin: 'https://a.example' }] }));
  }
  if (permsMatch && method === 'POST') {
    return Promise.resolve(jsonResponse({ ok: true, sessionId: decodeURIComponent(permsMatch[1]), requestId: parsed.requestId, allowed: parsed.allow, resolved: true }));
  }
  if (popupsMatch && method === 'GET') {
    return Promise.resolve(jsonResponse({ ok: true, sessionId: decodeURIComponent(popupsMatch[1]), popups: [{ sessionId: 'popup-1', url: 'https://popup.example/', title: 'Popup' }, { sessionId: '', url: 'https://x.example/' }] }));
  }
  if (frameMatch && method === 'GET') {
    // Cap probe: the session is alive.
    return Promise.resolve(new Response('fake-jpeg', { status: 200 }));
  }
  if (statusMatch && method === 'GET') {
    const id = decodeURIComponent(statusMatch[1]);
    return Promise.resolve(jsonResponse({ ok: true, sessionId: id, url: id === 'popup-1' ? 'https://popup.example/' : 'https://a.example/page' }));
  }
  return Promise.resolve(jsonResponse({ ok: false, error: `unexpected fetch ${method} ${url}` }, 404));
};

// ---------------------------------------------------------------------------
// Budget (pure)
// ---------------------------------------------------------------------------
await check('budget: defaults are 40 actions / 10 minutes / 44 rounds / 12 views', () => {
  assert.strictEqual(BROWSER_TASK_MAX_ACTIONS, 40, 'max actions must be 40');
  assert.strictEqual(BROWSER_TASK_MAX_MS, 10 * 60 * 1000, 'max time must be 10 minutes');
  assert.strictEqual(BROWSER_TASK_MAX_ROUNDS, 44, 'browser-work rounds must be 44 (40 + open/vision/summary)');
  assert.strictEqual(BROWSER_TASK_LIVE_VIEW_MAX, 12, 'live views per turn must be 12');
  const budget = newBrowserTaskBudget(1000);
  assert.deepStrictEqual(budget, { maxActions: 40, maxMs: 600000, startedAtMs: 1000 });
});

await check('budget: 0 steps allowed; 40 actions spent; time spent; spent message is a clean stop report', () => {
  const budget = newBrowserTaskBudget(1000);
  const fresh = checkBrowserTaskBudget(0, budget, 2000);
  assert.strictEqual(fresh.allowed, true, '0 steps must be allowed');
  // (assert.strictEqual narrows the discriminated union, so actionsLeft
  // is reachable here without another condition.)
  assert.strictEqual(fresh.actionsLeft, 40, '40 actions must be left at 0 steps');
  const spentActions = checkBrowserTaskBudget(40, budget, 2000);
  assert.strictEqual(spentActions.allowed, false, '40 steps must be spent');
  assert.strictEqual(spentActions.reason, 'actions', 'reason must be actions');
  const msg = formatBrowserTaskBudgetSpent(spentActions, budget);
  assert.ok(msg.includes('BROWSER TASK BUDGET SPENT'), 'spent message must name the budget');
  assert.ok(msg.includes('40 of 40'), 'spent message must say 40 of 40 actions used');
  assert.ok(msg.includes('Summarise briefly what you did'), 'spent message must ask for a done-vs-left summary');
  assert.ok(msg.includes('do NOT call another browser_* tool'), 'spent message must stop the driving');
  const spentTime = checkBrowserTaskBudget(3, budget, 1000 + 10 * 60 * 1000);
  assert.strictEqual(spentTime.allowed, false, '10 minutes must be spent');
  assert.strictEqual(spentTime.reason, 'time', 'reason must be time');
  assert.ok(formatBrowserTaskBudgetSpent(spentTime, budget).includes('10m used'), 'time message must say 10m used');
  assert.strictEqual(browserTaskProgressText(14, budget), '14/40 browser actions', 'progress text must be "14/40 browser actions"');
});

// ---------------------------------------------------------------------------
// browserWorker helpers (stubbed fetch)
// ---------------------------------------------------------------------------
await check('listLivePopups: maps the worker list, drops entries with no id', async () => {
  const popups = await listLivePopups('s1');
  assert.strictEqual(popups.length, 1, `one popup must survive, got ${JSON.stringify(popups)}`);
  assert.strictEqual(popups[0].sessionId, 'popup-1');
  assert.strictEqual(popups[0].url, 'https://popup.example/');
});

await check('listLivePermissions: maps the worker list, drops entries with no id', async () => {
  const perms = await listLivePermissions('s1');
  assert.strictEqual(perms.length, 1, `one request must survive, got ${JSON.stringify(perms)}`);
  assert.deepStrictEqual(perms[0], { id: 'perm-1', type: 'geolocation', origin: 'https://a.example' });
});

await check('decideLivePermission: posts requestId + allow, returns allowed/resolved; empty id throws before fetch', async () => {
  const decided = await decideLivePermission('s1', 'perm-1', true);
  assert.deepStrictEqual(decided, { requestId: 'perm-1', allowed: true, resolved: true });
  await assert.rejects(() => decideLivePermission('s1', '', true), /needs a request id/, 'empty request id must throw before any fetch');
});

await check('livePermissionLabel: maps the five hooked types', () => {
  assert.strictEqual(livePermissionLabel('geolocation'), 'location');
  assert.strictEqual(livePermissionLabel('camera'), 'camera');
  assert.strictEqual(livePermissionLabel('microphone'), 'microphone');
  assert.strictEqual(livePermissionLabel('camera+microphone'), 'camera and microphone');
  assert.strictEqual(livePermissionLabel('notifications'), 'notifications');
});

await check('getLiveSessionStatus: returns the worker status id + url', async () => {
  const status = await getLiveSessionStatus('popup-1');
  assert.deepStrictEqual(status, { id: 'popup-1', url: 'https://popup.example/' });
});

await check('adoptLiveSession: verifies + registers under the opener owner; foreign opener refused; full cap refused', async () => {
  resetLiveSessionOwnersForTests();
  const adopted = await adoptLiveSession('popup-1', 's1', 'legacy');
  assert.strictEqual(adopted.id, 'popup-1', 'adopt must return the popup id');
  assert.strictEqual(adopted.url, 'https://popup.example/', 'adopt must return the popup url');
  assert.strictEqual(canAccessLiveSession('popup-1', 'legacy'), true, 'the adopted popup must belong to the opener owner afterwards');
  resetLiveSessionOwnersForTests();
  setLiveSessionOwnerForTests('s2', 'pair-y');
  await assert.rejects(() => adoptLiveSession('popup-2', 's2', 'pair-x'), /belongs to another browser/, 'a foreign opener must be refused');
  resetLiveSessionOwnersForTests();
  setLiveSessionOwnerForTests('o1', 'pair-x');
  setLiveSessionOwnerForTests('o2', 'pair-x');
  await assert.rejects(() => adoptLiveSession('popup-9', 'o1', 'pair-x'), /Live browser tab limit reached/, 'a full per-pairing cap must refuse the adoption');
  resetLiveSessionOwnersForTests();
});

// ---------------------------------------------------------------------------
// executeNexusTool — popup adoption + permission surfacing
// ---------------------------------------------------------------------------
function clickCtx(): { liveSessions: { id: string; url?: string }[]; liveSessionId: string; liveSessionUrl: string; pairingId: null } {
  resetLiveSessionOwnersForTests();
  return {
    liveSessions: [{ id: 's1', url: 'https://a.example/page' }],
    liveSessionId: 's1',
    liveSessionUrl: 'https://a.example/page',
    pairingId: null,
  };
}

await check('browser_click (selector): popup adopted as a new tab, permission named, user answers it', async () => {
  const ctx = clickCtx();
  const result = await executeNexusTool('browser_click', { selector: '#open-popup' }, ctx);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(!result.error, `click must succeed, got: ${JSON.stringify(result)}`);
  assert.ok(message.includes('A popup opened as live browser tab 2'), `message must name the adopted tab 2, got: ${message}`);
  assert.ok(message.includes('https://popup.example/'), 'message must name the popup url');
  assert.ok(message.includes('pass tab: 2'), 'message must say how to switch to the popup tab');
  assert.strictEqual(ctx.liveSessions.length, 2, 'the turn tab list must gain the popup tab');
  assert.strictEqual(ctx.liveSessions[1].id, 'popup-1', 'the second tab must be the popup session');
  assert.ok(message.includes('location permission on https://a.example'), `message must name the waiting location permission, got: ${message}`);
  assert.ok(message.includes('waiting for the user to Allow or Deny'), 'message must say the USER answers the permission');
  assert.ok(message.includes('Do NOT decide it yourself'), 'message must forbid the agent deciding');
});

await check('browser_click (x/y via input): popup adopted the same way', async () => {
  const ctx = clickCtx();
  const result = await executeNexusTool('browser_click', { x: 50, y: 30 }, ctx);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(!result.error, `x/y click must succeed, got: ${JSON.stringify(result)}`);
  assert.ok(message.includes('A popup opened as live browser tab 2'), `x/y click must adopt the popup too, got: ${message}`);
  assert.strictEqual(ctx.liveSessions.length, 2, 'the turn tab list must gain the popup tab');
});

await check('browser_press_key: permission-only result names the request, adopts no tab', async () => {
  const ctx = clickCtx();
  const result = await executeNexusTool('browser_press_key', { key: 'Enter' }, ctx);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(!result.error, `press must succeed, got: ${JSON.stringify(result)}`);
  assert.ok(message.includes('camera and microphone permission on https://a.example'), `message must name the waiting camera+mic permission, got: ${message}`);
  assert.strictEqual(ctx.liveSessions.length, 1, 'no popup means no new tab');
});

// ---------------------------------------------------------------------------
// Static — orchestrator, routes, panel, matrix
// ---------------------------------------------------------------------------
await check('orchestrator: gates on the task budget; browser-work turns get 44 rounds; live views are 12', () => {
  assert.ok(!orchestratorSrc.includes('BROWSER_DRIVE_STEP_CAP'), 'the flat 12-action cap must be gone');
  assert.ok(orchestratorSrc.includes('checkBrowserTaskBudget(execCtx.browserDriveSteps'), 'the drive gate must check the task budget');
  assert.ok(orchestratorSrc.includes('formatBrowserTaskBudgetSpent'), 'the gate must use the clean stop report');
  assert.ok(orchestratorSrc.includes('BROWSER_TASK_MAX_ROUNDS'), 'the loops must use the task round budget');
  assert.ok(orchestratorSrc.includes('browserTaskBudget: browserWork ? newBrowserTaskBudget() : undefined'), 'the turn must start its budget when the browser opens');
  assert.ok(orchestratorSrc.includes('browserTaskProgressText('), 'drive steps must show live budget progress');
  assert.ok(orchestratorSrc.includes('LIVE_VIEW_MAX_PER_TURN = BROWSER_TASK_LIVE_VIEW_MAX'), 'live views must come from the task budget module');
});

await check('R1 H1: browse_job/task/resume are budget-gated; the budget starts on first browser-tool use', () => {
  const jobMatch = orchestratorSrc.match(/const BROWSER_JOB_TOOLS = new Set\(\[([^\]]+)\]\)/);
  assert.ok(jobMatch, 'BROWSER_JOB_TOOLS set not found in apiOrchestrator.ts');
  for (const name of ['browse_job', 'browse_task', 'browse_resume']) {
    assert.ok(jobMatch[1].includes(`'${name}'`), `BROWSER_JOB_TOOLS must include ${name}`);
  }
  assert.ok(orchestratorSrc.includes('BROWSER_DRIVE_TOOLS.has(callName) || BROWSER_JOB_TOOLS.has(callName)'), 'the drive gate must cover the job tools too');
  assert.ok(orchestratorSrc.includes('if (!execCtx.browserTaskBudget) execCtx.browserTaskBudget = newBrowserTaskBudget();'), 'the budget must start lazily on first browser-tool use, not only when the opening message matches resolveBrowserWork');
  // browse_vision is a single-shot read (page text, else one small
  // screenshot + one vision call) — deliberately not gated.
  const driveMatch = orchestratorSrc.match(/const BROWSER_DRIVE_TOOLS = new Set\(\[([^\]]+)\]\)/);
  assert.ok(driveMatch, 'BROWSER_DRIVE_TOOLS set not found');
  assert.ok(!driveMatch[1].includes('browse_vision'), 'browse_vision must NOT be a drive tool');
  assert.ok(!jobMatch[1].includes('browse_vision'), 'browse_vision must NOT be a job tool either');
});

await check('R1 M3: every gated drive/job attempt spends a budget step (success or failure)', () => {
  // The increment sits outside the success-only vision block: it runs
  // for every budgeted call, right after the tool executes.
  const from = orchestratorSrc.indexOf('// R1 M3 — every gated drive/job attempt spends a budget step');
  assert.ok(from >= 0, 'the M3 increment comment must exist');
  const block = orchestratorSrc.slice(from, from + 500);
  assert.ok(block.includes('if (isBudgetedBrowserCall) {'), 'the increment must be gated on the budgeted call, not on success');
  assert.ok(block.includes('execCtx.browserDriveSteps = (execCtx.browserDriveSteps || 0) + 1;'), 'the increment must count the attempt');
  // The vision block must no longer hold the increment (it used to
  // count successes only — the M3 bug).
  const visionFrom = orchestratorSrc.indexOf('// VISION-IN-THE-LOOP: after a successful driving action');
  assert.ok(visionFrom > from, 'the vision block must follow the M3 increment');
  const visionBlock = orchestratorSrc.slice(visionFrom, visionFrom + 600);
  assert.ok(!visionBlock.includes('browserDriveSteps ='), 'the vision block must not count steps (success-only counting is the M3 bug)');
  // Progress text is shown for gated calls even when they fail.
  assert.ok(orchestratorSrc.includes('const doneDetail = isBudgetedBrowserCall'), 'failed gated steps must still show budget progress');
});

await check('R2 L-3: the pre-turn browser-work goto counts as one drive step', () => {
  assert.ok(orchestratorSrc.includes('let browserWorkPreTurnDriveSteps = 0;'), 'the pre-turn step counter must exist next to the live-session id');
  assert.ok(orchestratorSrc.includes('browserWorkPreTurnDriveSteps = 1;'), 'a successful pre-turn goto must spend one drive step');
  assert.ok(orchestratorSrc.includes('browserDriveSteps: browserWorkPreTurnDriveSteps > 0 ? browserWorkPreTurnDriveSteps : undefined,'), 'buildExecCtx must seed the counted open into the turn budget (progress starts at 1/40, not 0/40 with the tab already open)');
  // The Tier-0 direct open is the whole turn (no budget, no loop after
  // it) — it documents why there is no step to count, instead of
  // silently skipping the count.
  assert.ok(orchestratorSrc.includes('R2 L-3 note: this Tier-0 open has no drive budget'), 'the direct open must document the no-budget case');
});

await check('server.ts: four Phase 5 routes exist, each owner-checked (S18-H8, sliced)', () => {
  for (const route of [
    "app.get('/api/browser/live/popups'",
    "app.post('/api/browser/live/popups'",
    "app.get('/api/browser/live/permissions'",
    "app.post('/api/browser/live/permissions'",
  ]) {
    assert.ok(serverSrc.includes(route), `missing route: ${route}`);
  }
  for (const helper of ['listLivePopups', 'adoptLiveSession', 'listLivePermissions', 'decideLivePermission']) {
    assert.ok(serverSrc.includes(helper), `server.ts must use ${helper}`);
  }
  const guards: [string, string][] = [
    ["app.get('/api/browser/live/popups'", "app.post('/api/browser/live/popups'"],
    ["app.post('/api/browser/live/popups'", "app.get('/api/browser/live/permissions'"],
    ["app.get('/api/browser/live/permissions'", "app.post('/api/browser/live/permissions'"],
    // R1 M2: end at the NEXT route (reader), not at the SSE comment —
    // the old end marker let the slice span the polish / stream
    // handlers, so the check passed when ANY route in that span had it.
    ["app.post('/api/browser/live/permissions'", "app.get('/api/browser/live/reader'"],
  ];
  for (const [start, end] of guards) {
    const from = serverSrc.indexOf(start);
    const to = serverSrc.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `cannot slice the ${start} handler`);
    const handler = serverSrc.slice(from, to);
    assert.ok(handler.includes('canAccessLiveSession(sessionId'), `${start} must check the session owner (S18-H8)`);
    assert.ok(handler.includes('অন্য ব্রাউজারের'), `${start} must refuse a foreign session with 403`);
  }
});

await check('panel: popup + permission banners, WS popup notice, poll + answer handlers', () => {
  assert.ok(panelSrc.includes("{popup.isLogin ? 'Login window' : 'Popup'}: {bannerHost(popup.url)"), 'the panel must show a popup/login banner with the popup host');
  assert.ok(panelSrc.includes('wants your {permissionLabel(req.type).toLowerCase()}?'), 'the panel must show a permission banner naming what the page wants');
  assert.ok(panelSrc.includes("msg.type === 'popup'"), 'the panel must handle the WS popup notice');
  assert.ok(panelSrc.includes('fetchPopups'), 'the panel must poll popups with the history refresh');
  assert.ok(panelSrc.includes('fetchPermissions'), 'the panel must poll permissions with the history refresh');
  assert.ok(panelSrc.includes("postLive('popups'"), 'the panel must adopt a popup through the site route');
  assert.ok(panelSrc.includes("postLive('permissions'"), 'the panel must answer a permission through the site route');
  assert.ok(panelSrc.includes('handleOpenPopup'), 'the panel must have an open-popup handler');
  assert.ok(panelSrc.includes('handleDecidePermission'), 'the panel must have a decide-permission handler');
  assert.ok(panelSrc.includes('{phase5Banners}'), 'both panel variants must render the Phase 5 banners');
});

await check('matrix + instruction: 40 actions / 10 minutes; popups + permissions named; CORE is 100 (three tools added in Phase 6, after this phase; four precise-edit tools later)', () => {
  const instruction = getNexusSystemInstruction('general');
  // The DRIVE BUDGET line lives in the browser-work section, which
  // only renders when the turn opened a browser — ask for it directly.
  const browserWorkInstruction = getNexusSystemInstruction('general', { browserWork: { site: 'Example', url: 'https://a.example', task: 'test the budget' } });
  assert.ok(browserWorkInstruction.includes('a budget of 40 browser actions or 10 minutes'), 'the DRIVE BUDGET line must say 40 actions / 10 minutes');
  assert.ok(!browserWorkInstruction.includes('at most 12 browser actions'), 'the stale 12-action wording must be gone');
  assert.ok(instruction.includes('A popup the page opens becomes a new live tab (never silently lost'), 'the matrix must say popups become tabs');
  assert.ok(instruction.includes('NEVER decide a permission yourself'), 'the matrix must forbid the agent deciding permissions');
  assert.ok(instruction.includes('102 core tools'), 'the matrix must still say 102 core tools');
  assert.strictEqual(CORE_TOOL_NAMES.size, 102, `CORE_TOOL_NAMES must be 102, got ${String(CORE_TOOL_NAMES.size)}`);
});

await check('/api/agent/browse is NOT added: no Phase 5 item needs it', () => {
  assert.ok(!browserWorkerSrc.includes('/api/agent/browse'), 'the site must not call /api/agent/browse');
  assert.ok(!serverSrc.includes('/api/agent/browse'), 'the site must not route /api/agent/browse');
});

if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed; failures:\n${failures.map((f) => `  - ${f}`).join('\n')}`);
  process.exit(1);
}
console.log(`\n${String(checks)}/${String(checks)} checks passed`);
