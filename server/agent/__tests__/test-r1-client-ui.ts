// Final audit Round 1, cluster F3 (client UI + 360px + phone UX).
//
// Run: npx tsx server/agent/__tests__/test-r1-client-ui.ts
// Exit 0 on pass, non-zero on failure.
//
// Static audit: reads the client sources and asserts the R1 fixes are
// present. No live browser needed (the 360px headless check is separate
// — see the fix report for screenshots).
//
// S05 C1 — header modals opened from the phone More menu were invisible:
// the menu container closes on any click inside it (max-sm:hidden) and
// the modals were inline DOM descendants of it. The modals are now
// portaled to document.body, so closing the menu cannot hide them.
// S05 H1 — the 391px mobile preview frame clipped at 360px (justify-center
// + overflow-auto pushes the overflow left, unreachable by scrolling).
// Safe centring (m-auto on the child) + max-w-full caps it.
// S05 H2 — VoiceCall is wired into the main CoderView UI (it used to be
// mounted only in the fallback view).
// S05 M1/M2/M3/M4/M5/M6, S03 M2/M3/L3/L4 — see the checks below.

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../../../src');

function read(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}

const CODER = read('components/GoogleAIStudioCoderView.tsx');
const APP = read('App.tsx');
const PANEL = read('components/LiveBrowserPanel.tsx');
const DEPLOY = read('components/DeployButton.tsx');
const GITHUB = read('components/GitHubConnectButton.tsx');
const FIREBASE = read('components/FirebaseConnectButton.tsx');
const PWA = read('components/PWAInstallButton.tsx');
const VOICE = read('components/VoiceCall.tsx');
const VOICE_INPUT = read('components/VoiceInput.tsx');
const TTS_PLAYER = read('components/voiceTtsPlayer.ts');
const SERVER = fs.readFileSync(path.join(HERE, '../../../server.ts'), 'utf8');
const CSS = read('index.css');

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function assertPresent(haystack: string, needle: string, where: string): void {
  assert.ok(haystack.includes(needle), `${where} is missing ${JSON.stringify(needle)}`);
}

function assertAbsent(haystack: string, needle: string, where: string): void {
  assert.ok(!haystack.includes(needle), `${where} still contains ${JSON.stringify(needle)}`);
}

// --- S05 C1: header modals are portaled out of the More dropdown ---
for (const [name, src] of [
  ['DeployButton', DEPLOY],
  ['GitHubConnectButton', GITHUB],
  ['FirebaseConnectButton', FIREBASE],
  ['PWAInstallButton', PWA],
] as const) {
  check(`S05 C1: ${name} modal is portaled to document.body`, () => {
    assertPresent(src, "import { createPortal } from 'react-dom';", name);
    assertPresent(src, 'createPortal(', name);
    assertPresent(src, 'document.body,', name);
  });
}
check('S05 C1: no fixed inset-0 modal is an inline child of the More menu anymore', () => {
  // The menu container still closes on inside clicks (intended — the
  // menu itself should close when a button is tapped); the modals
  // survive because they live under document.body now.
  assertPresent(CODER, 'onClick={() => { setMoreMenuOpen(false); }}', 'More menu close-on-click');
  for (const src of [DEPLOY, GITHUB, FIREBASE, PWA]) {
    assert.ok(!src.includes('{open && (\n        <div className="fixed inset-0'), 'a modal is still inline (not portaled)');
  }
});

// --- S05 M3: dialogs scroll on short viewports ---
for (const [name, src] of [
  ['DeployButton', DEPLOY],
  ['GitHubConnectButton', GITHUB],
  ['FirebaseConnectButton', FIREBASE],
  ['PWAInstallButton', PWA],
] as const) {
  check(`S05 M3: ${name} dialog scrolls on short viewports`, () => {
    assertPresent(src, 'overflow-y-auto', name);
    assertPresent(src, 'max-h-[90vh]', name);
  });
}

// --- S05 H1: mobile preview frame fits 360px ---
check('S05 H1: CoderView mobile frame is capped + safe-centred', () => {
  assertPresent(CODER, 'w-[375px] max-w-full m-auto h-[min(700px,calc(100dvh-10rem))]', 'CoderView mobile frame');
  assertAbsent(CODER, '"flex-1 overflow-auto flex items-center justify-center"', 'CoderView frame container must not justify-center');
});
check('S05 H1: fallback mobile frame is capped + safe-centred', () => {
  assertPresent(APP, 'w-[375px] max-w-full m-auto h-[min(720px,calc(100dvh-8rem))]', 'fallback mobile frame');
});

// --- S05 H2: live voice call in the main UI ---
check('S05 H2: CoderView mounts VoiceCall with the live-call props', () => {
  assertPresent(CODER, "import { VoiceCall, type VoiceCallControl } from './VoiceCall';", 'CoderView VoiceCall import');
  assertPresent(CODER, '<VoiceCall', 'CoderView VoiceCall mount');
  assertPresent(CODER, 'liveCallMode', 'CoderView liveCallMode prop');
  assertPresent(CODER, 'controlRef={liveCallControlRef}', 'CoderView controlRef wiring');
  assertPresent(CODER, 'onRequestPushToTalk={() => { onLiveCallModeChange?.(false); }}', 'CoderView push-to-talk fallback');
});
check('S05 H2: App passes the live-call state into CoderView', () => {
  assertPresent(APP, 'liveCallMode={liveCallMode}', 'App liveCallMode prop');
  assertPresent(APP, 'liveCallControlRef={liveCallControlRef}', 'App controlRef prop');
  // Audit A20 M77: the callback carries the server's turnId dedupe key.
  assertPresent(APP, "onLiveCallUserTurn={(text, turnId) => { appendVoiceTurn('user', text, turnId); }}", 'App voice-turn callback');
  // Audit A20 H34: the active session id is threaded to the live call.
  assertPresent(APP, 'liveCallConversationId={currentSessionId ?? undefined}', 'App live-call conversationId prop');
  assertPresent(CODER, 'conversationId={liveCallConversationId}', 'CoderView threads conversationId into VoiceCall');
});
check('S05 H2: Send acts as Stop while a live call runs in CoderView', () => {
  assertPresent(CODER, '(!isBusy && !liveCallActive && !input.trim())', 'Send enabled during a live call');
  assertPresent(CODER, 'isBusy || liveCallActive', 'Send shows Stop during a live call');
});

// --- S05 M1: fallback input row has min-w-0 ---
check('S05 M1: fallback chat input can shrink (min-w-0)', () => {
  assertPresent(APP, 'flex-1 min-w-0 bg-transparent px-4 py-4', 'fallback input');
});

// --- S05 M2: VoiceCall call bar fits 360px ---
check('S05 M2: VoiceCall call bar + error bubble are viewport-capped', () => {
  assert.ok(
    VOICE.includes('w-[min(22rem,calc(100vw-16px))]') || VOICE.includes('w-[min(18rem,calc(100vw-32px))]'),
    'call bar width is viewport-capped',
  );
  assertPresent(VOICE, 'w-[min(14rem,calc(100vw-32px))]', 'error bubble width');
  assertAbsent(VOICE, 'w-72 z-50', 'fixed w-72 call bar must be gone');
});

// --- S05 M4/M5: accessible names + visible focus indicator ---
check('S05 M4: icon-only buttons carry aria-labels', () => {
  const count = (src: string): number => (src.match(/aria-label/g) ?? []).length;
  assert.ok(count(APP) >= 10, `App.tsx has ${String(count(APP))} aria-labels, expected >= 10`);
  assert.ok(count(PANEL) >= 20, `LiveBrowserPanel.tsx has ${String(count(PANEL))} aria-labels, expected >= 20`);
  assert.ok(count(CODER) >= 20, `CoderView has ${String(count(CODER))} aria-labels, expected >= 20`);
  assertPresent(DEPLOY, 'aria-label="Close deploy dialog"', 'Deploy close button');
  assertPresent(GITHUB, 'aria-label="Close GitHub connect dialog"', 'GitHub close button');
  assertPresent(FIREBASE, 'aria-label="Close Firebase connect dialog"', 'Firebase close button');
  assertPresent(PWA, 'aria-label="Close install guide"', 'PWA guide close button');
});
check('S05 M5: global :focus-visible indicator exists', () => {
  assertPresent(CSS, ':focus-visible', 'index.css :focus-visible rule');
  assertPresent(CSS, 'outline: 2px solid', 'index.css focus outline');
});

// --- S05 L5: More-menu CSS rule is scoped to label spans ---
check('S05 L5: More-menu label rule is scoped, not over-broad', () => {
  assertAbsent(CSS, '.header-more-menu .hidden { display: inline; }', 'over-broad .hidden rule must be gone');
  assertPresent(CSS, '.header-more-menu button > span.hidden', 'scoped label rule');
});

// --- S05 L1/L2: text selection + wide-screen chat width ---
check('S05 L1: CoderView root no longer blocks text selection', () => {
  assertAbsent(CODER, 'overflow-hidden select-none', 'select-none on the CoderView root must be gone');
  assertPresent(CODER, 'select-text', 'message area is selectable');
});
check('S05 L2: chat column widens on xl screens', () => {
  assertPresent(CODER, 'max-w-2xl xl:max-w-4xl mx-auto', 'chat column xl width');
});

// --- S05 L4: fallback preview is full-width on phones ---
check('S05 L4: fallback preview overlays full-width below sm', () => {
  assertPresent(APP, 'w-full sm:w-1/2', 'chat pane below sm');
  assertPresent(APP, 'max-sm:absolute max-sm:inset-y-0 max-sm:right-0', 'preview pane overlay below sm');
});

// --- S03 M2: failed pause/resume must not claim state ---
check('S03 M2: failed pause does not claim taken-over state', () => {
  assertPresent(PANEL, 'Could not pause the agent', 'take-over failure notice');
  assertPresent(PANEL, 'takeover button to retry', 'take-over retry affordance');
  assertPresent(PANEL, 'Could not hand the browser back', 'give-back failure notice');
  // The taken-over set must not sit unconditionally after the try/catch.
  assert.ok(!PANEL.includes("console.warn('Live browser pause failed"), 'silent pause catch must be gone');
  assert.ok(!PANEL.includes("console.warn('Live browser resume failed"), 'silent resume catch must be gone');
});

// --- S03 M3: WS death mid-stream falls back to SSE ---
check('S03 M3: WS onerror/onclose fall back to SSE after frames flowed', () => {
  const midStreamFallbacks = (PANEL.match(/R1 S03 M3/g) ?? []).length;
  assert.ok(midStreamFallbacks >= 2, `expected >= 2 mid-stream SSE fallback sites, got ${String(midStreamFallbacks)}`);
});

// --- S03 L3: EventSource stops when the wake budget is exhausted ---
check('S03 L3: EventSource is closed on wake-budget exhaustion', () => {
  assertPresent(PANEL, 'R1 S03 L3', 'exhaustion close comment');
});

// --- S03 L4: permissions poll faster than the 30 s tick ---
check('S03 L4: permissions have their own faster poll', () => {
  assertPresent(PANEL, 'PERMISSIONS_REFRESH_MS = 10 * 1000', 'permissions poll interval');
  assertPresent(PANEL, 'void fetchPermissions(activeTabId); }, PERMISSIONS_REFRESH_MS);', 'permissions poll timer');
});

// --- S05 M6: browser toolbar is one scrollable row ---
check('S05 M6: browser toolbar is a single scrollable row', () => {
  assertPresent(PANEL, 'flex-nowrap overflow-x-auto', 'toolbar single row');
});

// --- R1 voice M3: transcribe has an overall deadline, client + server ---
check('R1 voice M3: transcribe fetch has a 30 s timeout with a plain error', () => {
  assertPresent(VOICE_INPUT, 'TRANSCRIBE_FETCH_TIMEOUT_MS = 30_000', 'VoiceInput timeout const');
  // r2p2-s26 M5: owned AbortController (cancellable) + 30 s timer.
  assertPresent(VOICE_INPUT, 'signal: controller.signal', 'VoiceInput fetch timeout');
  assertPresent(VOICE_INPUT, '}, TRANSCRIBE_FETCH_TIMEOUT_MS);', 'VoiceInput timeout timer');
  assertPresent(VOICE_INPUT, 'Transcription timed out — try again.', 'VoiceInput plain timeout error');
});
check('R1 voice M3: server transcribe loop has a 30 s overall deadline', () => {
  assertPresent(SERVER, 'TRANSCRIBE_OVERALL_TIMEOUT_MS = 30_000', 'server transcribe deadline const');
  assertPresent(SERVER, 'const transcribeDeadline = Date.now() + TRANSCRIBE_OVERALL_TIMEOUT_MS', 'server transcribe deadline');
  assertPresent(SERVER, 'Groq Whisper timed out (30 s failover deadline).', 'server transcribe timeout error');
});

// --- R1 voice L2: both interims render separately with prefixes ---
check('R1 voice L2: user and assistant interims render as separate prefixed lines', () => {
  assertPresent(VOICE, 'You: {interimUser}', 'VoiceCall user interim prefix');
  assertPresent(VOICE, 'Model: {interimAssistant}', 'VoiceCall assistant interim prefix');
  assertAbsent(VOICE, 'const interim = interimUser || interimAssistant;', 'masking single-interim line must be gone');
  assertAbsent(VOICE, '{interimUser ? `You: ${interim}` : interim}', 'unprefixed assistant interim must be gone');
});

// --- R1 voice L3: seenVoiceTurnIdsRef is cleared + bounded ---
check('R1 voice L3: voice turn dedupe set is cleared on session switch / call end and bounded', () => {
  assertPresent(APP, 'seenVoiceTurnIdsRef.current.clear()', 'dedupe set is cleared');
  assertPresent(APP, 'if (seenVoiceTurnIdsRef.current.size >= 1000) seenVoiceTurnIdsRef.current.clear();', 'dedupe set is bounded');
  assertPresent(APP, 'if (!liveCallActive) seenVoiceTurnIdsRef.current.clear();', 'dedupe set clears when the call ends');
});

// --- R1 voice L6: VoiceInput stops the mic on unmount ---
check('R1 voice L6: VoiceInput has an unmount cleanup stopping the mic', () => {
  assertPresent(VOICE_INPUT, "import React, { useState, useRef, useEffect } from 'react';", 'VoiceInput imports useEffect');
  assertPresent(VOICE_INPUT, 'recorder?.stream.getTracks().forEach((t) => { t.stop(); });', 'VoiceInput stops recorder tracks on unmount');
  assertPresent(VOICE_INPUT, 'recorder.onstop = null;', 'VoiceInput detaches onstop on unmount');
});

// --- R1 voice L7: long replies are spoken in chunks ---
// (R2 voice N4 reshaped the loop: an index loop + fetchChunk closure so
// the next chunk prefetches while the current one plays — the chunk
// iteration + first-chunk memory record are unchanged.)
check('R1 voice L7: TTS player splits long replies into chunks', () => {
  assertPresent(TTS_PLAYER, 'export function splitSpeechChunks', 'splitSpeechChunks exists');
  assertPresent(TTS_PLAYER, 'for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1)', 'speakReply iterates chunks');
  assertPresent(TTS_PLAYER, 'const fetchP = nextFetch ?? fetchChunk(chunkIndex);', 'speakReply fetches each chunk in order');
  assertPresent(TTS_PLAYER, 'recordText: spoken', 'first chunk carries the full reply for the memory record');
  assertAbsent(TTS_PLAYER, '.slice(0, 4000);', 'silent 4000-char truncation must be gone');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
