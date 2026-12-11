// Call-panel-top proof — position-only change, no behaviour touched.
// Run: npx tsx scripts/call-panel-top-proof.mts
// Proves (static, source-level — no headless browser exists in this
// sandbox, so no screenshot is taken here):
//  (a) VoiceCall's active call bar is pinned to the TOP of the viewport:
//      `fixed top-16 left-1/2 -translate-x-1/2`, just below the h-16
//      header (h-14 in the coder view, so an 8px gap there), centred,
//      width capped to the viewport (22rem max, 16px side margins at
//      360px) — the same `fixed top-16` pattern the coder view's
//      checkpoint toast already uses and ships.
//  (b) the old position is gone: no `absolute bottom-full` on the
//      active call bar.
//  (c) the look is unchanged: dark card, slate border, green waveform,
//      dark Mute button, red End button — same classes as before.
//  (d) behaviour is untouched: start/end/mute/transcript wiring,
//      the mic button and the error bubble are exactly as before.
//  (e) both scroll areas pad their top while a call is active
//      (App.tsx + GoogleAIStudioCoderView.tsx, `liveCallActive &&
//      "pt-40"` ≈ 160px > the bar's ~150px worst case with two interim
//      lines), so no message hides under the fixed bar; the headers
//      themselves are unchanged.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => readFileSync(path.join(root, rel), 'utf8');

let checks = 0;
function check(name: string, cond: boolean): void {
  checks += 1;
  assert.ok(cond, name);
  console.log(`  ok ${String(checks)}. ${name}`);
}

const voiceCall = read('src/components/VoiceCall.tsx');
const app = read('src/App.tsx');
const coder = read('src/components/GoogleAIStudioCoderView.tsx');

// (a) bar pinned at top, centred, viewport-capped.
check(
  'active call bar is fixed top-16, centred, viewport-capped',
  // z-[120] (R2-P2-S26-L12): the call bar sits above modals (z-[110]),
  // not under them as the old z-50 did.
  voiceCall.includes(
    'fixed top-16 left-1/2 -translate-x-1/2 w-[min(22rem,calc(100vw-16px))] z-[120]',
  ),
);
// (b) old bottom-anchored position gone from the active bar.
// L3: assert both slice markers exist first — if the second marker
// vanished, indexOf would return -1, the slice would be '', and every
// check below would pass vacuously on an empty string.
const activeBarStart = voiceCall.indexOf('{isActive && (');
const activeBarEnd = voiceCall.indexOf('{error && callState');
check('active-bar start marker exists', activeBarStart !== -1);
check('active-bar end marker exists after the start marker', activeBarEnd > activeBarStart);
const activeBar = voiceCall.slice(activeBarStart, activeBarEnd);
check('active-bar slice is non-empty', activeBar.length > 0);
check('active call bar has no absolute bottom-full positioning', !activeBar.includes('absolute bottom-full'));
check('active call bar has no bottom-full anchor at all', !activeBar.includes('bottom-full'));
// (c) look unchanged.
check('dark card + slate border + rounded + shadow kept', activeBar.includes('bg-slate-900/95 border border-slate-700 rounded-xl shadow-2xl'));
check('green speaking waveform kept', activeBar.includes("bg-emerald-400 animate-pulse"));
check('dark Mute button kept', activeBar.includes('bg-slate-800 hover:bg-slate-700'));
check('red End button kept', activeBar.includes('bg-rose-600 hover:bg-rose-500'));
check('Speaking label kept', voiceCall.includes("if (state === 'speaking') return 'Speaking…'"));
// (d) behaviour untouched.
for (const token of [
  'const startCall = (): void => {',
  'const endCall = (): void => {',
  'const toggleMute = (): void => {',
  'onUserTurnRef.current(text, turnId)',
  'onAssistantTurnRef.current(text, turnId)',
  'clientRef.current?.setMuted(next)',
  "aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}",
]) {
  check(`behaviour wiring intact: ${token.slice(0, 44)}`, voiceCall.includes(token));
}
check(
  'error bubble still anchored above the mic button (unchanged)',
  voiceCall.includes('absolute bottom-full right-0 mb-2 w-[min(14rem,calc(100vw-32px))]'),
);
check(
  'mic button classes unchanged',
  voiceCall.includes("p-2 sm:p-2.5 rounded-xl transition-all flex items-center justify-center min-w-[40px] sm:min-w-[44px]"),
);
// (e) scroll-area top padding while a call is active; headers unchanged.
check(
  'App messages area pads top while a call is active',
  app.includes('liveCallActive && "pt-40"'),
);
check(
  'coder messages area pads top while a call is active',
  coder.includes('liveCallActive && "pt-40"'),
);
check(
  'App header still h-16 sticky top-0 z-40',
  app.includes('h-16 border-b border-slate-800 flex items-center justify-between px-4 sm:px-6 bg-[#020617]/90 backdrop-blur-md sticky top-0 z-40'),
);
check(
  'coder header still h-14 sticky top-0 z-30',
  coder.includes('h-14 border-b border-slate-800/80 flex items-center justify-between px-3 sm:px-4 bg-[#131314] sticky top-0 z-30'),
);

console.log(`call-panel-top-proof: ${String(checks)} checks passed`);
