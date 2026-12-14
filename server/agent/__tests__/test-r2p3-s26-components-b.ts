// Pass 3 fix slice S26 (components-b) — pins for R2-P3-S26-M1..M9 + L1..L11.
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s26-components-b.ts
// Behavioural where a pure function exists (rejection pruning,
// Sandpack HTML/sanitize, message merge, skills payload, TTS settle
// race); source pins for the React wiring with no headless runtime.
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareSandpackConfig } from '../../../src/components/SandpackPreview.tsx';
import { pruneRejectedKeys, mergePoolChange } from '../../../src/components/SecretsModal.tsx';
import { mergeSessionMessages } from '../../../src/components/SidebarDrawer.tsx';
import { parseSkillsPayload } from '../../../src/components/ToolsModal.tsx';
import { settleWithin } from '../../../src/components/voiceTtsPlayer.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
let checks = 0;
function pin(cond: boolean, label: string) {
  checks += 1;
  assert.ok(cond, label);
}

// ---- M2: rejection pruning by id; ambiguous same-name never guessed ----
{
  const mk = (id: string, name: string, provider = 'gemini') => ({
    id, name, provider: provider as never, apiKey: 'k', model: 'm', isActive: true, rpmLimit: 15, status: 'healthy' as const,
  });
  const list = [mk('a', 'GEMINI (m)'), mk('b', 'GEMINI (m)')];
  const byId = pruneRejectedKeys(list, [{ id: 'b', name: 'GEMINI (m)', provider: 'gemini', reason: 'bad' }]);
  pin(byId.pruned.length === 1 && byId.pruned[0].id === 'b' && byId.kept[0].id === 'a', 'M2 id rejection prunes exactly that key');
  const amb = pruneRejectedKeys(list, [{ name: 'GEMINI (m)', provider: 'gemini', reason: 'bad' }]);
  pin(amb.pruned.length === 0 && amb.kept.length === 2 && amb.ambiguous.length === 1, 'M2 ambiguous same-name rejection prunes nothing, reported ambiguous');
  const single = pruneRejectedKeys([mk('only', 'GEMINI (m)')], [{ name: 'GEMINI (m)', provider: 'gemini' }]);
  pin(single.pruned.length === 1 && single.ambiguous.length === 0, 'M2 unambiguous name rejection still prunes');
  const pref = pruneRejectedKeys(list, [{ name: 'GEMINI (m)', provider: 'gemini' }], 'a');
  pin(pref.pruned.length === 1 && pref.pruned[0].id === 'a', 'M2 preferId disambiguates');
  // Two rejections, two same-name keys: count matches, still ambiguous
  // per-rejection without ids — never guess which is which.
  const two = pruneRejectedKeys(list, [
    { name: 'GEMINI (m)', provider: 'gemini' },
    { name: 'GEMINI (m)', provider: 'gemini' },
  ]);
  pin(two.pruned.length === 0 && two.ambiguous.length === 2, 'M2 repeated ambiguous rejections prune nothing');
}

// ---- M4: cross-tab three-way merge ----
{
  const mk = (id: string, isActive = true) => ({
    id, name: id, provider: 'gemini' as never, apiKey: `k-${id}`, model: 'm', isActive, rpmLimit: 15, status: 'healthy' as const,
  });
  // We toggled A off; other tab deleted B and added C meanwhile.
  const prev = [mk('a'), mk('b')];
  const next = [mk('a', false), mk('b')];
  const current = [mk('a'), mk('c')];
  const merged = mergePoolChange(prev, next, current);
  pin(merged.map((k) => k.id).join(',') === 'a,c' && merged[0].isActive === false, 'M4 toggle merged, other-tab delete+add preserved');
  // We added D; other tab toggled A. No double-add on retry.
  const merged2 = mergePoolChange(prev, [...prev, mk('d')], [mk('a', false), mk('b'), mk('d')]);
  pin(merged2.filter((k) => k.id === 'd').length === 1 && merged2[0].isActive === false, 'M4 add merged once, other-tab toggle preserved');
  // We deleted B; other tab edited B — deletion wins, A untouched.
  const merged3 = mergePoolChange(prev, [mk('a')], [mk('a'), mk('b', false)]);
  pin(merged3.length === 1 && merged3[0].id === 'a', 'M4 delete merged over other-tab edit');
}

// ---- M5: continue merge keeps local-only turns ----
{
  const msg = (role: string, text: string) => ({ role, parts: [{ text }] });
  const existing = [msg('user', 'hi'), msg('model', 'hello'), msg('user', 'local only')];
  const pulled = [msg('user', 'hi'), msg('model', 'hello')];
  const merged = mergeSessionMessages(existing, pulled);
  pin(merged.length === 3 && merged[2].parts?.[0]?.text === 'local only', 'M5 local-only turn survives pull-down merge');
  pin(mergeSessionMessages(existing, []).length === 3, 'M5 empty pull-down keeps local messages');
  pin(mergeSessionMessages([], pulled).length === 2, 'M5 empty local takes pulled messages');
  const dupLocal = [msg('user', 'hi'), msg('user', 'hi')];
  pin(mergeSessionMessages(dupLocal, [msg('user', 'hi')]).length === 2, 'M5 duplicate local turn kept (count-aware)');
}

// ---- L10: Sandpack entry strip + string/comment-safe sanitize ----
{
  const html = '<html><body><div id="root"></div>'
    + '<script type="module" src="/src/main.tsx?v=1"></script>'
    + '<script src="/scripts/main.js"></script>'
    + '<script type="module" src="https://cdn.example.com/index.js"></script>'
    + '<script src="https://cdn.example.com/lib.js"></script>'
    + '</body></html>';
  const cfg = prepareSandpackConfig({ '/index.html': html, '/src/main.tsx': 'export {};' });
  const out = cfg.sandpackFiles['/public/index.html'].code;
  pin(!out.includes('/src/main.tsx?v=1'), 'L10 query-string module entry stripped');
  pin(out.includes('/scripts/main.js'), 'L10 legitimate non-module main.js kept');
  pin(out.includes('cdn.example.com/index.js'), 'L10 external module index.js kept');
  pin(out.includes('cdn.example.com/lib.js'), 'L10 external lib kept');

  const code = [
    'const sample = "import.meta.env.VITE_X";',
    "// import.meta.env in a comment",
    'const real = import.meta.env.VITE_Y;',
    'const label = "from \'./foo.js\'";',
    "import thing from './thing.js';",
    'const tpl = `env is ${import.meta.env.VITE_Z}`;',
  ].join('\n');
  const cfg2 = prepareSandpackConfig({ '/src/main.tsx': code });
  const out2 = cfg2.sandpackFiles['/src/main.tsx'].code;
  pin(out2.includes('"import.meta.env.VITE_X"'), 'L10 string literal not rewritten');
  pin(out2.includes('// import.meta.env in a comment'), 'L10 comment not rewritten');
  pin(!out2.includes('const real = import.meta.env'), 'L10 real import.meta.env rewritten');
  pin(out2.includes('"from \'./foo.js\'"'), 'L10 extension inside string kept');
  pin(out2.includes("from './thing'"), 'L10 real relative extension stripped');
  pin(!out2.includes('${import.meta.env'), 'L10 template expression rewritten');
}

// ---- L7: skills payload shape ----
{
  pin(parseSkillsPayload({}) === null, 'L7 empty body is a load error, not 0 skills');
  pin(parseSkillsPayload({ skills: [] }) === null, 'L7 missing tools array is a load error');
  pin(parseSkillsPayload({ tools: [] }) === null, 'L7 missing skills array is a load error');
  const ok = parseSkillsPayload({ skills: [{ name: 'a' }, { name: 'a' }, { bad: 1 }], tools: [{ name: 't' }] });
  pin(ok !== null && ok.skills.length === 1 && ok.tools.length === 1, 'L7 valid payload deduped + filtered');
  const empty = parseSkillsPayload({ skills: [], tools: [] });
  pin(empty !== null && empty.skills.length === 0, 'L7 genuinely empty arrays are valid');
}

// ---- L11: resume race settles ----
{
  const hung = new Promise<void>(() => { /* never settles */ });
  const raced = await settleWithin(hung, 20);
  pin(raced === false, 'L11 hung resume race times out instead of hanging');
  pin(await settleWithin(Promise.resolve(), 1000) === true, 'L11 settled resume reports true');
  pin(await settleWithin(Promise.reject(new Error('x')), 1000) === false, 'L11 rejected resume reports false');
}

// ---- Source pins ----
const SECRETS = read('src/components/SecretsModal.tsx');
pin(SECRETS.includes('signal: AbortSignal.timeout(30_000)'), 'M1 test-key fetch has a deadline');
const MANAGER = read('src/lib/secretsManager.ts');
pin(MANAGER.includes('signal: AbortSignal.timeout(timeoutMs)') && MANAGER.includes('timeoutMs = 30_000'), 'M1 pool-sync POST has a deadline');
pin(MANAGER.includes('id: typeof r.id'), 'M2 sync parser carries rejected id');
const SERVER = read('server.ts');
pin(SERVER.includes('rejected.push({ id: k.id,'), 'M2 server rejection carries key id');
pin(SECRETS.includes('ambiguous'), 'M2 ambiguity surfaced in modal');
pin(SECRETS.includes('disabled={poolBusy || bulkBusy || importBusy}'), 'M3 sign-in/out disabled while mutation runs');
pin(SECRETS.includes('identityRef.current !== capturedIdentity'), 'M3 identity re-checked inside queued work');
pin(SECRETS.includes("window.addEventListener('storage'"), 'M4 cross-tab storage listener reloads pool');
pin(SECRETS.includes('const mutationChainRef = { current: Promise.resolve() }'), 'M4 module-level mutation queue shared by mounts');
pin(!SECRETS.includes('line: string; status:'), 'L1 bulk results store no pasted line');
pin(SECRETS.includes('setBulkResults([])'), 'L1 bulk results cleared on close/open');
pin(SECRETS.includes('setPoolRuntimeMap({})') && SECRETS.includes('setPoolList([])') && SECRETS.includes('setStickyKeyId(null)'), 'L2 runtime map/list/sticky cleared on identity/open');
pin(SECRETS.includes('clearDraftTestResult'), 'L3 draft test result cleared on field change');
pin(SECRETS.includes("delete next[id]"), 'L3 row test result cleared on model change');

const DRAWER = read('src/components/SidebarDrawer.tsx');
pin(!DRAWER.includes('getSession(sessionId).catch(() => null)'), 'M5 failed local read is not treated as no session');
pin(DRAWER.includes('mergeSessionMessages(existing.messages, messages)'), 'M5 continue merges messages');
pin(DRAWER.includes('setCloudConvs((prev) => prev.filter((c) => c.id !== id))'), 'M6 delete removes cloud row immediately');
pin(DRAWER.includes('navGenRef') && DRAWER.includes('shouldAutoSelect'), 'M7 completion checks navigation generation');
pin(DRAWER.includes('disabled={sessionSwitchDisabled || actionBusyId !== null}'), 'M7 new chat / menu gated while action runs');
pin(DRAWER.includes('res.status === 404'), 'M8 local clone fallback only on explicit 404');
pin(DRAWER.includes('googleAuth.user?.uid') || DRAWER.includes('userIdentity'), 'L4 cloud list reloads on sign-in/out');
pin(!DRAWER.includes("role={isCloudOnly ? undefined : 'button'}"), 'L5 row is not role=button wrapping buttons');
pin(DRAWER.includes('aria-label={`Open chat: ${row.title}`}'), 'L5 title is a real button');

const VOICE = read('src/components/VoiceInput.tsx');
pin(VOICE.includes('grantedStream'), 'M9 granted stream tracked for catch cleanup');
pin(VOICE.includes('grantedStream?.getTracks().forEach'), 'M9 catch stops granted tracks');

const TOOLS = read('src/components/ToolsModal.tsx');
pin(TOOLS.includes("fetch('/api/skills', { signal: AbortSignal.timeout(20_000) })"), 'L7 skills fetch has timeout');
pin(TOOLS.includes('parseSkillsPayload(body)'), 'L7 skills payload shape-validated');
pin(TOOLS.includes('inputEcho') && TOOLS.includes('output.input'), 'L8 executed input echoed with output');

const SAND = read('src/components/SandpackPreview.tsx');
pin(SAND.includes("fullscreen && sandpack.status === 'timeout'"), 'L9 fullscreen timeout shows status/Reload');

const SETTINGS = read('src/components/SettingsModal.tsx');
pin(SETTINGS.includes('window.confirm') && SETTINGS.includes('Adopt browser'), 'L6 adopt requires confirmation naming the browser');
pin(SETTINGS.includes('disabled={adoptingId !== null}'), 'L6 refresh disabled while adopting');

const TTS = read('src/components/voiceTtsPlayer.ts');
pin(TTS.includes('if (speakSeq !== seq) return;') && TTS.includes('settleWithin(ctx.resume()'), 'L11 stop-during-fetch resolves, resume raced');

console.log(`test-r2p3-s26-components-b: ${String(checks)} checks passed`);
