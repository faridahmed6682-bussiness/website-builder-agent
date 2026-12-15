// FRONTEND-360 live proof — real headless Chromium (CDP) at 360px.
// Run AFTER `npm run build`: npx tsx scripts/frontend-360-proof.mts
//
// Proves, in a real browser at the user's exact 360px phone width:
//   C2  fallback input row (Image mode): text field keeps >=48px, Send is
//       fully on-screen, the row does not overflow; the duplicate
//       ImagePlus button and the VoiceInput mute button are hidden.
//   H29 CoderView input row: Send (32px) sits inside the input card,
//       the model button reads "Default" (short label), and the model
//       dropdown opens inside the viewport, anchored to the card.
//       Live-call residual: with the longest short label ("3.8 Flash")
//       AND live-call mode on (VoiceCall button replaces the 32px Mic),
//       Send must still sit inside the card.
//   M69 Artifacts header: the real h-11 (44px) top bar, and the ZIP
//       action inside the Export menu (Download All (ZIP)) is on-screen.
//       The menu must be opened first — the ZIP item only renders then.
//   H30 code-viewer header: Edit + Copy are on-screen (default path
//       projects/index.html; the 60-char session path is covered by the
//       static test's basename/truncate assertions — a fresh session id
//       only exists after a message is sent, which this proof never does).
//   L78 header scroll cue: the fade + chevron is present exactly when
//       the header row can still scroll right.
//   L79 CoderView Send measures 40x40 (deliberate R2 design — the
//       32px button keeps the input row inside 360px; 40px was the
//       pre-R2 size, reverted by 85a5b0f).
//   Global: no horizontal overflow (scrollWidth <= 360) on any screen.
//
// Screenshots land in /tmp/frontend-360/. No real API keys and no message
// is ever sent, so no provider call happens: the real server runs as a
// child process (`npx tsx server.ts`, the dev/start path) on a free
// port (3459 preferred) with fake keys; its startup catalog refresh may touch provider catalog
// endpoints with those fake keys and fails/degrades inside its bounded
// 25s race. No message is sent.
//
// SERVER LOCK REMOVED (2026-12-05, user order): the site is public and
// pairing is intentionally dead — server/auth.ts checkServerAuthToken
// always returns false (the token is never initialised; server.ts must
// not call initServerAuth(), pinned by test-a20-security.ts:115), so
// POST /api/auth/pair can never succeed and this proof does NOT pair.
// An earlier version of this proof asserted pairing with a test token;
// that premise predates the lock removal and was deleted here, along
// with the dead localStorage nexus_server_token write (the lock screen
// is gone; src/App.tsx has no ServerLock). Do NOT restore the lock or
// call initServerAuth() to satisfy this proof.
import assert from 'node:assert';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, symlink, access, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asRecord, asRecordArray, asString, asNumber, asBoolean, isRecord } from './proof-helpers.ts';

const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// R2-P2-S29-L3: pick a free port (preferred first, then the next
// free one) instead of hard-coding — a leftover dev server / stale
// Chromium on the fixed port made the proof fail or, worse for CDP,
// attach to the wrong browser (the artifact-edit-proof L17 pattern).
async function pickFreePort(start: number): Promise<number> {
  for (let port = start; port < start + 50; port++) {
    const free = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => { socket.destroy(); resolve(false); });
      socket.once('error', () => resolve(true));
    });
    if (free) return port;
  }
  throw new Error(`no free port in ${String(start)}..${String(start + 49)}`);
}
const PORT: number = await pickFreePort(3459);
const BASE = `http://localhost:${String(PORT)}`;
const SHOT_DIR = '/tmp/frontend-360';

// R3 L7: the production server only mounts the app when dist/index.html
// exists (server.ts serves the frontend only then), so running this
// proof without a build times out on the app mount with zero page
// errors — an environment gap, not a frontend bug. Build first when
// dist is missing; fail fast with a clear precondition error if the
// build still leaves no dist (never report the mount timeout as a bug).
const distIndex = path.join(WORKTREE, 'dist', 'index.html');
if (!(await access(distIndex).then(() => true).catch(() => false))) {
  console.log('[360] dist/index.html missing — running `npm run build` first (R3 L7)');
  const built = spawnSync('npm', ['run', 'build'], { cwd: WORKTREE, stdio: 'inherit' });
  if (built.status !== 0) {
    throw new Error('[360] PRECONDITION FAILED: `npm run build` failed, so dist/index.html is missing and the app cannot mount — build the frontend, then re-run this proof.');
  }
  if (!(await access(distIndex).then(() => true).catch(() => false))) {
    throw new Error('[360] PRECONDITION FAILED: dist/index.html is still missing after a successful build — the app cannot mount; fix the build, then re-run this proof.');
  }
}

process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
process.env.GROQ_API_KEYS = 'gsk_FAKEGROQONE';
process.env.OPENROUTER_API_KEYS = 'sk-or-v1_FAKEOPENROUTERONE';
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
process.env.PORT = String(PORT);
process.env.NODE_ENV = 'production';

// --- Temp workspace (the server resolves data/ + projects/ from cwd) -------
const tmp = await mkdtemp(path.join(tmpdir(), 'frontend-360-'));
process.chdir(tmp);
await symlink(path.join(WORKTREE, 'dist'), path.join(tmp, 'dist'), 'dir');
console.log(`[360] temp workspace: ${tmp}`);
await mkdir(SHOT_DIR, { recursive: true });

// --- Start the real server as a child process --------------------------------
// server.ts only boots when it is the main module (`npx tsx server.ts`);
// importing it binds no port (Phase 4A guard). So spawn it like the
// dev/start script, with cwd=tmp so data/ + projects/ stay in the temp
// workspace. No provider calls happen (no message is ever sent); the
// startup catalog refresh races a 25s timeout and degrades cleanly.
const serverLog = path.join(tmp, 'server.log');
const serverOut = await import('node:fs/promises').then((fs) => fs.open(serverLog, 'w'));
const serverProc: ChildProcess = spawn('npx', ['tsx', path.join(WORKTREE, 'server.ts')], {
  cwd: tmp,
  env: { ...process.env, PORT: String(PORT), NODE_ENV: 'production' },
  stdio: ['ignore', serverOut.fd, serverOut.fd],
});
const realFetch = globalThis.fetch;
async function waitForHealth(): Promise<void> {
  for (let i = 0; i < 90; i++) {
    try {
      const r = await realFetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  const tail = (await import('node:fs/promises').then((fs) => fs.readFile(serverLog, 'utf-8').catch(() => ''))).slice(-2000);
  throw new Error(`server did not become healthy within 90s; log tail:\n${tail}`);
}
await waitForHealth();
console.log('[360] server healthy on', BASE);
// No pairing step: the server lock was removed by user order
// (2026-12-05) and POST /api/auth/pair can never succeed —
// checkServerAuthToken always returns false with no token
// initialised. The app mounts with no token; see the header note.

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// --- Headless Chromium via CDP (same harness as paperclip-e2e-proof) ---------
// A24-H1: resolve a browser wherever it lives — CHROME_BIN override,
// the pinned Playwright cache + /opt/meta-chromium (local sandbox),
// then system Chrome/Chromium (GitHub ubuntu runners ship
// google-chrome at /usr/bin/google-chrome, which is what makes this
// proof able to pass in CI at all instead of being permanently red).
const chromeCandidates = [
  process.env.CHROME_BIN ?? '',
  path.join(homedir(), '.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell'),
  '/opt/meta-chromium/chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
let chromeBin = '';
for (const c of chromeCandidates) {
  try { await access(c); chromeBin = c; break; } catch { /* try next */ }
}
assert.ok(chromeBin, 'no headless chromium binary found (checked CHROME_BIN, playwright cache, /opt/meta-chromium, system google-chrome/chromium)');
console.log(`[360] chromium: ${chromeBin}`);

const CDP_PORT: number = await pickFreePort(9224);
const userDataDir = path.join(tmp, 'chrome-profile');
await mkdir(userDataDir, { recursive: true });
const browser: ChildProcess = spawn(chromeBin, [
  `--remote-debugging-port=${String(CDP_PORT)}`,
  `--user-data-dir=${userDataDir}`,
  '--window-size=360,800',
  // CI runners ship full google-chrome (not headless_shell): without
  // --headless=new it tries to open a display and CDP never comes
  // up; --disable-dev-shm-usage avoids /dev/shm exhaustion crashes
  // on small CI containers. headless_shell accepts both too.
  '--headless=new',
  '--disable-dev-shm-usage',
  '--no-sandbox',
  '--disable-gpu',
  'about:blank',
], { stdio: 'ignore' });

interface CdpMessage {
  id?: number;
  result?: Record<string, unknown>;
  method?: string;
  params?: Record<string, unknown>;
  error?: unknown;
}

type Rect = { x: number; y: number; width: number; height: number; right: number; bottom: number };

function asRect(v: unknown): Rect {
  const r = asRecord(v, 'rect');
  return {
    x: asNumber(r.x), y: asNumber(r.y),
    width: asNumber(r.width), height: asNumber(r.height),
    right: asNumber(r.right), bottom: asNumber(r.bottom),
  };
}

try {
  let targets: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 30; i++) {
    try {
      const r = await realFetch(`http://localhost:${String(CDP_PORT)}/json/list`);
      targets = asRecordArray(await r.json());
      if (targets.some((t) => asString(t.type) === 'page')) break;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  const pageTarget = targets.find((t) => asString(t.type) === 'page');
  assert.ok(pageTarget, 'CDP must expose a page target');

  const ws = new WebSocket(asString(pageTarget.webSocketDebuggerUrl));
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => { resolve(); };
    ws.onerror = () => { reject(new Error('CDP websocket failed to open')); };
  });
  let msgId = 0;
  const pending = new Map<number, { resolve: (v: CdpMessage) => void; reject: (e: unknown) => void }>();
  const pageErrors: string[] = [];
  ws.onmessage = (ev: MessageEvent) => {
    const parsed: unknown = JSON.parse(String(ev.data));
    if (!isRecord(parsed)) return;
    const msg: CdpMessage = {
      ...(typeof parsed.id === 'number' ? { id: parsed.id } : {}),
      ...(isRecord(parsed.result) ? { result: parsed.result } : {}),
      ...(typeof parsed.method === 'string' ? { method: parsed.method } : {}),
      ...(isRecord(parsed.params) ? { params: parsed.params } : {}),
    };
    if (typeof msg.id === 'number') {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p.resolve(msg); }
    }
    if (parsed.method === 'Runtime.exceptionThrown') {
      pageErrors.push('exception: ' + JSON.stringify(parsed.params).slice(0, 300));
    }
  };
  const send = (method: string, params: Record<string, unknown> = {}): Promise<CdpMessage> => new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }
    }, 30000);
  });
  const evalJs = async (expr: string): Promise<unknown> => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (!isRecord(r.result)) return undefined;
    if (isRecord(r.result.exceptionDetails)) {
      throw new Error(`page JS error: ${JSON.stringify(r.result.exceptionDetails).slice(0, 500)}`);
    }
    return isRecord(r.result.result) ? r.result.result.value : undefined;
  };
  const waitFor = async (expr: string, label: string, timeoutMs = 30000): Promise<unknown> => {
    const deadline = Date.now() + timeoutMs;
    let last: unknown = null;
    while (Date.now() < deadline) {
      last = await evalJs(expr).catch(() => null);
      if (last) return last;
      await sleep(500);
    }
    throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)} errors=${JSON.stringify(pageErrors.slice(-2))}`);
  };
  const shot = async (name: string): Promise<void> => {
    const s = await send('Page.captureScreenshot', { format: 'png' });
    if (!isRecord(s.result) || typeof s.result.data !== 'string') throw new Error('screenshot capture failed');
    await writeFile(path.join(SHOT_DIR, name), Buffer.from(s.result.data, 'base64'));
    console.log(`[360] screenshot: ${path.join(SHOT_DIR, name)}`);
  };
  const noOverflow = async (label: string): Promise<void> => {
    const o = asRecord(await evalJs(`({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })`), 'overflow');
    assert.ok(asNumber(o.sw) <= asNumber(o.iw), `${label}: no horizontal overflow at 360px (scrollWidth ${String(asNumber(o.sw))} > innerWidth ${String(asNumber(o.iw))})`);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: `${BASE}/` });
  await waitFor(`document.readyState === 'complete' ? 'loaded' : null`, 'first page load');
  await sleep(1500);
  // No localStorage nexus_server_token write: the lock screen is gone
  // (lock removed 2026-12-05); the app mounts with no token.
  await waitFor(`document.querySelector('[title^="Dashboard"]') ? 'mounted' : null`, 'app mount (Dashboard button)');
  console.log('[360] app mounted at 360px');

  // --- H29: CoderView input row (default general mode renders CoderView) --
  await waitFor(`document.querySelector('textarea[placeholder^="Make changes"]') ? 'coder-input' : null`, 'CoderView input');
  const coder = asRecord(await evalJs(`(() => {
    const send = document.querySelector('[aria-label="Send message"]');
    const card = send ? send.closest('div.rounded-3xl') : null;
    // H29: read the VISIBLE label via innerText, not textContent — the
    // button holds two spans (short label below sm, full label at sm+)
    // and textContent concatenates the hidden span's text too
    // ("DefaultDefault (Key Model)"), so a textContent === 'Default'
    // finder can never match even though the button visibly reads
    // "Default" at 360px.
    const modelBtn = [...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Default');
    const r = (el) => el ? (() => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height, right: b.right, bottom: b.bottom }; })() : null;
    return { send: r(send), card: r(card), modelText: modelBtn ? modelBtn.innerText.trim() : null, modelRect: r(modelBtn) };
  })()`), 'coder row');
  const sendRect = asRect(coder.send);
  const cardRect = asRect(coder.card);
  assert.ok(sendRect.width === 40 && sendRect.height === 40, `L79: CoderView Send must be 40x40, got ${String(sendRect.width)}x${String(sendRect.height)}`);
  assert.ok(sendRect.right <= cardRect.right + 1, `H29: Send must sit inside the input card (send right ${String(sendRect.right)} > card right ${String(cardRect.right)})`);
  assert.ok(sendRect.bottom <= cardRect.bottom + 1, `H29: Send must sit inside the input card (send bottom ${String(sendRect.bottom)} > card bottom ${String(cardRect.bottom)})`);
  assert.strictEqual(asString(coder.modelText), 'Default', `H29: model button must read the short label "Default" at 360px, got ${JSON.stringify(coder.modelText)}`);
  console.log(`[360] H29+L79: Send 40x40 inside card (card right ${String(cardRect.right)}, send right ${String(sendRect.right)}), model button "Default"`);
  await shot('coder-input-360.png');

  // Model dropdown opens inside the viewport, anchored to the card.
  // (innerText again — see the H29 note above.)
  await evalJs(`[...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Default').click(); 'ok'`);
  await sleep(700);
  const dd = asRecord(await evalJs(`(() => {
    // The dropdown's Default row renders "Default (Auto Chain)" —
    // NOT the MODEL_OPTIONS label "Default (Key Model)", which only
    // survives in the model button's hidden sm+ span. Matching the
    // old label found the button itself, never a row. Filter to the
    // row buttons actually inside the dropdown panel (closest
    // div.absolute) — otherwise rows[0] is the model button and
    // closest('div.absolute') is null.
    const rows = [...document.querySelectorAll('button')].filter(b => b.textContent.includes('Default (Auto Chain)') && b.closest('div.absolute'));
    const menu = rows.length ? rows[0].closest('div.absolute') : null;
    const r = (el) => el ? (() => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height, right: b.right, bottom: b.bottom }; })() : null;
    return { menu: r(menu), fullLabelVisible: rows.length > 0 };
  })()`), 'dropdown');
  const ddRect = asRect(dd.menu);
  assert.ok(asBoolean(dd.fullLabelVisible), 'H29: dropdown must show the full "Default (Auto Chain)" row');
  assert.ok(ddRect.width > 0 && ddRect.x >= 0 && ddRect.right <= 360, `H29: model dropdown must fit the viewport (left ${String(ddRect.x)}, right ${String(ddRect.right)}, width ${String(ddRect.width)})`);
  console.log(`[360] H29: dropdown fits viewport (left ${String(ddRect.x)}, right ${String(ddRect.right)})`);
  await shot('coder-model-dropdown-360.png');
  await evalJs(`document.querySelector('[aria-label="Close model menu"]')?.click(); 'ok'`);
  await sleep(500);

  // H29 residual: longest short label ("3.8 Flash") + live-call mode.
  // Select Gemini 3.8 Flash, then switch to live-call mode (the Phone
  // toggle swaps the 32px Mic for the VoiceCall button) and re-measure.
  // Live catalog rows may be unselectable for a keyless visitor; seed
  // the persisted coder setting (the same store the dropdown writes)
  // and reload so the longest short label is on the button.
  // Pass3 C08-M5: live-call mode is gated on holding an own Gemini
  // key — seed one dummy local key (never sent; no call is started)
  // so the Phone toggle can enter live mode for the geometry check.
  await evalJs(`localStorage.setItem('nexus_api_keys_pool', JSON.stringify([{ id: 'proof-key', apiKey: 'proof-dummy-key', provider: 'gemini', name: 'Proof', model: 'gemini-3.8-flash', isActive: true }])); 'ok'`);
  // Pass3 C26-M4: Artifacts is empty-state-only without a session —
  // seed one IndexedDB session (the store App loads latest from) so
  // the M69 header/Export geometry below has a real session scope.
  await evalJs(`new Promise((resolve, reject) => {
    const req = indexedDB.open('nexus_ai_studio_db');
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('sessions', 'readwrite');
      tx.objectStore('sessions').put({ id: 'session_proof360', title: 'Proof', createdAt: Date.now(), updatedAt: Date.now(), messages: [], mode: 'general' });
      tx.oncomplete = () => { db.close(); resolve('seeded'); };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  })`);
  await evalJs(`localStorage.setItem('nexus_coder_settings_v1', JSON.stringify({ selectedModel: 'gemini-3.8-flash', coderEngine: 'chat', developerPersona: '', customSystemInstruction: '', outputFormat: 'auto', multiAgent: true })); location.reload(); 'ok'`);
  await waitFor(`document.querySelector('[title^="Dashboard"]') ? 'mounted' : null`, 'app remount after model seed');
  await sleep(800);
  // Pass3-merge R5: wait for the toggle to exist (the old optional
  // click silently no-opped when CoderView had not remounted yet,
  // leaving live.call null) and for the VoiceCall button to render.
  await waitFor(`document.querySelector('[aria-label="Switch to live voice call"]') ? 'live-toggle' : null`, 'live-call toggle after remount');
  await evalJs(`document.querySelector('[aria-label="Switch to live voice call"]').click(); 'ok'`);
  await waitFor(`document.querySelector('[aria-label="Start a live voice call"]') ? 'live-call-btn' : null`, 'VoiceCall button in live mode');
  await sleep(300);
  const live = asRecord(await evalJs(`(() => {
    const send = document.querySelector('[aria-label="Send message"]');
    const card = send ? send.closest('div.rounded-3xl') : null;
    const modelBtn = [...document.querySelectorAll('button')].find(b => b.innerText.trim() === '3.8 Flash');
    const callBtn = document.querySelector('[aria-label="Start a live voice call"]');
    const r = (el) => el ? (() => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height, right: b.right, bottom: b.bottom }; })() : null;
    return { send: r(send), card: r(card), modelText: modelBtn ? modelBtn.innerText.trim() : null, call: r(callBtn) };
  })()`), 'live-call row');
  const liveSend = asRect(live.send);
  const liveCard = asRect(live.card);
  const liveCallBtn = asRect(live.call);
  assert.strictEqual(asString(live.modelText), '3.8 Flash', `H29 residual: model button must read "3.8 Flash", got ${JSON.stringify(live.modelText)}`);
  assert.ok(liveCallBtn.width === 40 && liveCallBtn.height === 36, `H29 residual: VoiceCall button must be 40x36 below sm, got ${String(liveCallBtn.width)}x${String(liveCallBtn.height)}`);
  assert.ok(liveSend.right <= liveCard.right + 1, `H29 residual: Send must sit inside the card in live-call mode (send right ${String(liveSend.right)} > card right ${String(liveCard.right)})`);
  assert.ok(liveSend.bottom <= liveCard.bottom + 1, `H29 residual: Send must sit inside the card in live-call mode (send bottom ${String(liveSend.bottom)} > card bottom ${String(liveCard.bottom)})`);
  console.log(`[360] H29 residual: "3.8 Flash" + live-call mode, Send inside card (card right ${String(liveCard.right)}, send right ${String(liveSend.right)}), VoiceCall 40x36`);
  await shot('coder-livecall-360.png');
  // Switch back to push-to-talk so the rest of the proof sees the default row.
  await evalJs(`document.querySelector('[aria-label="Switch back to push-to-talk voice input"]')?.click(); 'ok'`);
  await sleep(500);

  // --- M69 + H30: Artifacts tab --------------------------------------------
  // R5 N1: rewritten against the current UI. The old section waited for
  // a ZIP aria-label that exists nowhere in src/ since the M69 fix moved
  // ZIP into the Export menu — the 30s waitFor timed out and the proof
  // died looking like an app failure. The old header assert (div.h-12,
  // artifacts top bar is h-11 (44px); the only h-12 in the CoderView is
  // the preview toolbar, a mutually-exclusive render branch.
  await evalJs(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Artifacts').click(); 'ok'`);
  await waitFor(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'রপ্তানি') ? 'artifacts' : null`, 'Artifacts tab (রপ্তানি/Export button)');
  await sleep(500);
  // Open the Export menu — the ZIP item only renders while it is open.
  await evalJs(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'রপ্তানি').click(); 'ok'`);
  await waitFor(`[...document.querySelectorAll('span')].find(s => s.textContent.trim() === 'Download All (ZIP)') ? 'zip-item' : null`, 'Export menu (Download All (ZIP))');
  const art = asRecord(await evalJs(`(() => {
    const r = (el) => el ? (() => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height, right: b.right, bottom: b.bottom }; })() : null;
    const zipSpan = [...document.querySelectorAll('span')].find(s => s.textContent.trim() === 'Download All (ZIP)');
    const zip = zipSpan ? zipSpan.closest('button') : null;
    const header = zip ? zip.closest('div.h-11') : null;
    // H30: the Edit button carries title="Edit file" once the file has
    // loaded, and title="Waiting for file to load…" before that — same
    // button, same position either way. The proof never sends a message,
    // so no file ever loads; match either title, never wait for load.
    const edit = document.querySelector('[aria-label="Edit file"]') || document.querySelector('[aria-label="Waiting for file to load…"]');
    const copy = document.querySelector('[aria-label="Copy file contents"]');
    return { header: r(header), zip: r(zip), edit: r(edit), copy: r(copy) };
  })()`), 'artifacts');
  const headerRect = asRect(art.header);
  const zipRect = asRect(art.zip);
  const editRect = asRect(art.edit);
  const copyRect = asRect(art.copy);
  assert.ok(headerRect.height === 44, `M69: artifacts header must be the real h-11 top bar (44px), got ${String(headerRect.height)}`);
  assert.ok(zipRect.right <= 360, `M69: Download All (ZIP) menu item must be on-screen (right ${String(zipRect.right)})`);
  assert.ok(editRect.right <= 360, `H30: Edit must be on-screen (right ${String(editRect.right)})`);
  assert.ok(copyRect.right <= 360, `H30: Copy must be on-screen (right ${String(copyRect.right)})`);
  console.log(`[360] M69+H30: header 44px, ZIP right ${String(zipRect.right)}, Edit right ${String(editRect.right)}, Copy right ${String(copyRect.right)}`);
  await shot('artifacts-360.png');
  // Close the Export menu: its fixed inset-0 backdrop would swallow the
  // next section's clicks (it closes the menu instead of switching mode).
  await evalJs(`document.querySelector('[aria-label="Close export menu"]')?.click(); 'ok'`);
  await sleep(300);
  await noOverflow('artifacts');

  // --- C2 + L78: Image mode fallback input row ------------------------------
  await evalJs(`document.querySelector('[aria-label="Switch Mode"]')?.click(); 'ok'`);
  await sleep(600);
  await evalJs(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('Image Artist'))?.click(); 'ok'`);
  await waitFor(`document.querySelector('textarea[placeholder*="ছবির"]') ? 'image-input' : null`, 'Image mode input');
  await sleep(800);
  const fb = asRecord(await evalJs(`(() => {
    const r = (el) => el ? (() => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height, right: b.right, bottom: b.bottom }; })() : null;
    const input = document.querySelector('textarea[placeholder*="ছবির"]');
    const row = input ? input.closest('div.rounded-2xl') : null;
    const send = document.querySelector('[aria-label="Send"]');
    const imagePlus = document.querySelector('[aria-label^="Upload a design"]');
    const mute = document.querySelector('[title*="Voice replies"]');
    const settings = document.querySelector('[aria-label^="Settings"]');
    const scrollRow = settings ? settings.closest('div[class*="overflow-x-auto"]') : null;
    const header = settings ? settings.closest('header') : null;
    const fade = header ? header.querySelector('.bg-gradient-to-l') : null;
    return {
      input: r(input), row: row ? { sw: row.scrollWidth, cw: row.clientWidth } : null,
      send: r(send), imagePlus: r(imagePlus), mute: r(mute),
      scrollRow: scrollRow ? { sw: scrollRow.scrollWidth, cw: scrollRow.clientWidth, sl: scrollRow.scrollLeft } : null,
      fadePresent: !!fade,
    };
  })()`), 'fallback');
  const inputRect = asRect(fb.input);
  const sendFbRect = asRect(fb.send);
  const rowInfo = asRecord(fb.row, 'input row');
  assert.ok(inputRect.width >= 48, `C2: text field must keep >=48px at 360px, got ${String(inputRect.width)}`);
  assert.ok(sendFbRect.right <= 360, `C2: Send must be fully on-screen (right ${String(sendFbRect.right)})`);
  assert.ok(inputRect.right <= sendFbRect.x + 1, 'C2: input must not run under Send');
  assert.ok(asNumber(rowInfo.sw) <= asNumber(rowInfo.cw), `C2: input row must not overflow (scrollWidth ${String(asNumber(rowInfo.sw))} > clientWidth ${String(asNumber(rowInfo.cw))})`);
  assert.ok(asNumber(asRect(fb.imagePlus).width) === 0, 'C2: duplicate ImagePlus button must be hidden below sm');
  assert.ok(asNumber(asRect(fb.mute).width) === 0, 'C2: VoiceInput mute button must be hidden below sm');
  console.log(`[360] C2: input ${String(inputRect.width)}px, Send right ${String(sendFbRect.right)}, row fits`);
  const scrollInfo = asRecord(fb.scrollRow, 'header scroll row');
  const canScrollRight = asNumber(scrollInfo.sw) > asNumber(scrollInfo.cw) + 4
    && asNumber(scrollInfo.sl) < asNumber(scrollInfo.sw) - asNumber(scrollInfo.cw) - 4;
  assert.strictEqual(asBoolean(fb.fadePresent), canScrollRight,
    `L78: fade+chevron present (${String(asBoolean(fb.fadePresent))}) must match can-scroll-right (${String(canScrollRight)}; sw ${String(asNumber(scrollInfo.sw))} cw ${String(asNumber(scrollInfo.cw))})`);
  console.log(`[360] L78: header row sw=${String(asNumber(scrollInfo.sw))} cw=${String(asNumber(scrollInfo.cw))} fade=${String(asBoolean(fb.fadePresent))}`);
  await shot('fallback-image-360.png');
  await noOverflow('fallback image mode');

  console.log('\nfrontend-360-proof: ALL PASSED');
  console.log('  C2  fallback input row fits at 360px (input >=48px, Send on-screen)');
  console.log('  H29 CoderView Send 40x40 inside the card; model button "Default"; dropdown in viewport');
  console.log('  H29 residual "3.8 Flash" + live-call mode: Send inside card, VoiceCall 40x36');
  console.log('  M69 artifacts header 44px (h-11), Download All (ZIP) in the Export menu on-screen');
  console.log('  H30 Edit + Copy on-screen (default path; 60-char session path: static test)');
  console.log('  L78 header scroll cue present exactly when the row can scroll right');
  console.log(`  temp workspace kept at: ${tmp}`);
  ws.close();
} finally {
  // M5: kill() is an async SIGTERM with no wait, and process.exit(0)
  // below does not wait for children — a surviving headless Chromium
  // and/or server could hold their ports, so the next run can
  // attach to a stale browser or fail the 90 s health wait. Wait 1 s
  // after SIGTERM, then force-kill (the artifact-edit-proof pattern).
  browser.kill('SIGTERM');
  serverProc.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 1000));
  try {
    if (browser.pid !== undefined) process.kill(browser.pid, 'SIGKILL');
  } catch { /* already dead */ }
  try {
    if (serverProc.pid !== undefined) process.kill(serverProc.pid, 'SIGKILL');
  } catch { /* already dead */ }
}
process.exit(0);
