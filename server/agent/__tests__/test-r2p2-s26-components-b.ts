// Pass 2 fix slice S26 (components-b) — pins for R2-P2-S26-M1..M9 +
// L1..L14 (incl. deduped S27-L1 -> M2, S18-L3 -> M5).
//
// Run: npx tsx server/agent/__tests__/test-r2p2-s26-components-b.ts
// Behavioural where a pure function exists (Sandpack sanitize/HTML,
// TTS sanitize/decode, rejection pruning); source pins for the React
// wiring that has no headless runtime.
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareSandpackConfig } from '../../../src/components/SandpackPreview.tsx';
import { sanitizeForSpeech, base64ToFloat32 } from '../../../src/components/voiceTtsPlayer.ts';
import { pruneRejectedKeys } from '../../../src/components/SecretsModal.tsx';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../../../src');
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf8');
let checks = 0;
function pin(cond: boolean, label: string) {
  checks += 1;
  assert.ok(cond, label);
}

// ---- M8: JS files get JS-valid env replacement, TS keeps the cast ----
{
  const cfg = prepareSandpackConfig({
    '/src/main.jsx': 'const k = import.meta.env.VITE_X;\nconsole.log(k);',
    '/src/App.tsx': 'const k = import.meta.env.VITE_X;\nexport default () => null;',
  });
  const js = cfg.sandpackFiles['/src/main.jsx'].code;
  pin(js.includes('(globalThis.__NEXUS_ENV__ ?? {})'), 'M8 js env replacement is JS-valid');
  pin(!js.includes(' as {'), 'M8 no TS cast injected into .jsx');
  pin(cfg.sandpackFiles['/src/App.tsx'].code.includes('as { __NEXUS_ENV__'), 'M8 TS keeps cast');
}
// ---- L11c: entry script stripped regardless of attribute order ----
{
  const html = '<html><body><div id="root"></div>'
    + '<script src="/src/main.tsx" type="module"></script>'
    + '<script type="module" src="/src/index.jsx"></script>'
    + '<script src="https://cdn.example.com/lib.js"></script>'
    + '</body></html>';
  const cfg = prepareSandpackConfig({ '/index.html': html, '/src/App.jsx': 'export default () => null;' });
  const out = cfg.sandpackFiles['/public/index.html'].code;
  pin(!out.includes('/src/main.tsx'), 'L11 src-before-type entry stripped');
  pin(!out.includes('/src/index.jsx'), 'L11 type-before-src entry stripped');
  pin(out.includes('cdn.example.com/lib.js'), 'L11 external script kept');
}
// ---- L8: unclosed fence + PCM decode ----
{
  pin(sanitizeForSpeech('Hello ```js\nconst x = 1;') === 'Hello', 'L8 unclosed fence stripped to end');
  pin(sanitizeForSpeech('Hi ```code``` there') === 'Hi there', 'L8 closed fence stripped');
  pin(base64ToFloat32('').length === 0, 'L8 empty audio decodes empty');
  const odd = Buffer.from([0x00, 0x40, 0xff]).toString('base64'); // 3 bytes
  pin(base64ToFloat32(odd).length === 1, 'L8 odd trailing byte dropped');
}
// ---- M2: rejection pruning consumes one, prefers the new key ----
{
  const mk = (id: string, name: string, provider = 'gemini') => ({
    id, name, provider: provider as never, apiKey: 'k', model: 'm', isActive: true, rpmLimit: 15, status: 'healthy' as const,
  });
  const list = [mk('old', 'GEMINI (m)'), mk('new', 'GEMINI (m)')];
  const { kept, pruned } = pruneRejectedKeys(list, [{ name: 'GEMINI (m)', provider: 'gemini', reason: 'bad' }], 'new');
  pin(pruned.length === 1 && pruned[0].id === 'new', 'M2 rejection prunes preferred (new) key');
  pin(kept.length === 1 && kept[0].id === 'old', 'M2 same-name old key kept');
  const none = pruneRejectedKeys(list, [{ name: 'GEMINI (m)', provider: 'groq' }]);
  pin(none.pruned.length === 0 && none.kept.length === 2, 'M2 provider mismatch prunes nothing');
}

// ---- Source pins ----
const SECRETS = read('components/SecretsModal.tsx');
pin(SECRETS.includes('enqueuePoolMutation') && SECRETS.includes('mutationChainRef'), 'M1 mutations serialised');
pin(SECRETS.includes('writeListGuarded(poolStorageKey(), prev)'), 'M2/S27-L1 guarded rollback');
pin(SECRETS.includes('sync.rejected.length > 0') && SECRETS.includes('pruneRejectedKeys(next'), 'M2 any rejection pruned+reported');
pin(SECRETS.includes('importBusy') && SECRETS.includes('Import করা যায়নি'), 'M3 import failure surfaced + busy guard');
pin(SECRETS.includes('retryLines') && SECRETS.includes('bulkBusyRef.current = false'), 'M4 failed bulk lines kept, busy in finally');
pin(SECRETS.includes('identityRef.current !== identity') && SECRETS.includes('loadSeqRef'), 'L1 pool-status identity/seq guard');
pin(SECRETS.includes('testResults') && !SECRETS.includes('setTestResult('), 'L2 per-id test results');
pin(SECRETS.includes('fetchingModelsProvider') && SECRETS.includes('modelsSeqRef'), 'L3 per-provider live-models guard');
pin(SECRETS.includes("setBulkText('')") && SECRETS.includes('serverOnlyPool'), 'L13 secrets cleared on close, server pool deduped');
pin((SECRETS.match(/\{syncError && \(/g) ?? []).length === 1, 'L13 syncError rendered once');

const VOICE = read('components/VoiceInput.tsx');
pin(VOICE.includes('cancelTranscription') && VOICE.includes('transcribeAbortRef'), 'M5/S18-L3 cancel aborts transcription');
pin(VOICE.includes('generationRef') && VOICE.includes('mountedRef'), 'M5 generation+mount guard');
pin(VOICE.includes("'TimeoutError'") && VOICE.includes('MAX_RECORDING_MS'), 'L7 TimeoutError + recording cap');
pin(VOICE.includes("state !== 'listening' && state !== 'transcribing'"), 'L7 stop reachable while disabled');

const DRAWER = read('components/SidebarDrawer.tsx');
pin(DRAWER.includes('beginAction') && DRAWER.includes('actionBusyRef'), 'M6 drawer actions serialised');
pin(DRAWER.includes('serverCloneId') && DRAWER.includes('Never fall back'), 'M6 no local fallback after server clone');
pin(DRAWER.includes('existing.messages') && DRAWER.includes('cloudDeleted'), 'M6 continue preserves local, delete surfaces cloud failure');
pin(DRAWER.includes('role="dialog"') && DRAWER.includes('useModalKeyboard') && DRAWER.includes('aria-label={`Open chat: ${row.title}`}') && !DRAWER.includes("role={isCloudOnly ? undefined : 'button'}"), 'M9 dialog semantics + real title button (r2p3 L5, stricter)');

const TOOLS = read('components/ToolsModal.tsx');
pin(TOOLS.includes('const execute =') && TOOLS.includes('cancelRun') && TOOLS.includes('output.tab === activeTab'), 'M7 timeout/cancel/tagged output');
pin(TOOLS.includes('parseToolResponse(res)') && TOOLS.includes('skillsError'), 'L4 loadSkills guarded + error state');
pin(TOOLS.includes('skillFilter') && TOOLS.includes('slice(0, 100)') && TOOLS.includes('scrollDetailIntoView'), 'L5 filter + cap + detail scroll');
pin(TOOLS.includes('if (lang === sandboxLang) return;'), 'L6 same-language tap is a no-op');
pin(TOOLS.includes('[exit code') && TOOLS.includes('copyTimerRef') && TOOLS.includes('break-all max-h-60'), 'L14 bash stderr/exit, copy timer, break-all');

const SAND = read('components/SandpackPreview.tsx');
pin(SAND.includes('errorExpanded') && !SAND.includes('{!fullscreen && activeError'), 'L11 fullscreen + expandable error');
pin(SAND.includes("sandpack.status === 'timeout'") && SAND.includes('Reload'), 'L11 reload button on timeout');

const SETTINGS = read('components/SettingsModal.tsx');
pin(SETTINGS.includes('loadSeqRef') && SETTINGS.includes("pairings.status === 'error'") && SETTINGS.includes('Number.isFinite(ts)'), 'L9 generation guard, error refresh, relativeTime guard');

const PWA = read('components/PWAInstallButton.tsx');
pin(PWA.includes('isMobile') && PWA.includes('কম্পিউটারে'), 'L10a desktop install guide');
const OFFLINE = read('components/OfflineIndicator.tsx');
pin(OFFLINE.includes('role="status"') && OFFLINE.includes('motion-safe:animate-pulse'), 'L10b offline live region + reduced motion');
const TEAM = read('components/TeamStatus.tsx');
pin(TEAM.includes('aria-label') && TEAM.includes('sr-only'), 'L10c team status text alternative');

const CALL = read('components/VoiceCall.tsx');
pin(CALL.includes('z-[120]') && CALL.includes('aria-live="polite"'), 'L12 call bar above modals + live region');
pin(!CALL.includes("disabled={callState !== 'listening'"), 'L12 mute available while connecting');

const TTS = read('components/voiceTtsPlayer.ts');
// S18-L6 replaced the rawRate check with validTtsSampleRate (also
// rejects >48000 / non-number / NaN, falling back to 24000) and the
// fetch path must route the server rate through it.
pin(TTS.includes('return typeof rate === \'number\' && rate >= 8000 && rate <= 48000 ? rate : 24000;')
  && TTS.includes('validTtsSampleRate(isRecord(data) ? data.sampleRateHz : undefined)')
  && TTS.includes('samples.length === 0'), 'L8 sample-rate + empty-audio validation');

pin(VOICE.includes('KEEPS the transcript'), 'M5 SR stop-tap keeps transcript, only transcribing tap cancels');
pin(DRAWER.includes('!cloudDeleted && googleAuth.user'), 'M6 no cloud-delete warning when signed out');
pin(!DRAWER.includes('e.target !== e.currentTarget') && DRAWER.includes('nested interactive is invalid ARIA'), 'M9/L5 no nested interactive row (r2p3, stricter)');
pin(TOOLS.includes('skillsCountLabel') && TOOLS.includes('toolsCountLabel'), 'L4 tab/pipeline counts never claim 0 on load failure');

console.log(`test-r2p2-s26-components-b: ${String(checks)} checks passed`);
