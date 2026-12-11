// Round 2 voice fixes — pins for audit R2 findings N1–N7 (voice /
// live-call / TTS slice, base main 4c75e95).
//
// Run: npx tsx server/agent/__tests__/test-r2-voice-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Mostly source pins (the R1 test-r1-client-ui.ts pattern) for wiring
// that has no headless runtime — App/Dashboard/SidebarDrawer handler
// guards and UI disables — plus constant/behaviour pins where a value
// can be imported: the 4401 close code must match on both sides of
// the WS (N3), the TTS chunk size must equal the server cap (N7).
// Behavioural proof for the client logic lives in
// src/lib/__tests__/test-live-call.ts (§12 N3, §13 N2, §14 N4) and for
// the server 4401 close in test-voice-live.ts §5.
//
//   N1 — switching chats / New Chat mid-call ends the live call first
//        (handlers) and disables session switching while live (UI).
//   N2 — LiveCallClient promotes the last interim to a final turn on
//        End and on unexpected close (pins here, behaviour in
//        test-live-call.ts §13).
//   N3 — ?token= is sent only as a retry after a 4401 close; the
//        server closes no-auth upgrades with 4401 (pins here, behaviour
//        in test-live-call.ts §12 + test-voice-live.ts §5).
//   N4 — speakReply prefetches the next chunk while the current one
//        plays (pin here, behaviour in test-live-call.ts §14).
//   N5 — the dead server { type: 'text' } case is gone; the dialect is
//        exactly what the client speaks.
//   N6 — Whisper no longer forces language 'bn' (auto-detect); the
//        SpeechRecognition path keeps 'bn-BD' as its default only.
//   N7 — TTS chunk size is the full 5000-char server cap (fewer quota
//        units per reply) and the per-chunk quota cost is documented.

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TTS_SPEAK_CHUNK_CHARS, splitSpeechChunks } from '../../../src/components/voiceTtsPlayer.ts';
import { MAX_TTS_CHARS } from '../voiceTts.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../../../src');
const SERVER = path.join(HERE, '../../../server.ts');

function read(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}

const APP = read('App.tsx');
const DASHBOARD = read('components/Dashboard.tsx');
const DRAWER = read('components/SidebarDrawer.tsx');
const LIVE_CALL = read('lib/liveCall.ts');
const TTS_PLAYER = read('components/voiceTtsPlayer.ts');
const VOICE_INPUT = read('components/VoiceInput.tsx');
const SERVER_TS = fs.readFileSync(SERVER, 'utf8');
const VOICE_LIVE = fs.readFileSync(path.join(HERE, '../voiceLive.ts'), 'utf8');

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
  assert.ok(!haystack.includes(needle), `${where} must not contain ${JSON.stringify(needle)}`);
}

/** Assert `first` appears before `second` inside `span`. */
function assertOrder(span: string, first: string, second: string, where: string): void {
  const i = span.indexOf(first);
  const j = span.indexOf(second);
  assert.ok(i !== -1, `${where}: missing ${JSON.stringify(first)}`);
  assert.ok(j !== -1, `${where}: missing ${JSON.stringify(second)}`);
  assert.ok(i < j, `${where}: ${JSON.stringify(first)} must come before ${JSON.stringify(second)}`);
}

/** Source span of one top-level const arrow function, from its
 * declaration to the next top-level declaration marker. */
function fnSpan(src: string, decl: string, nextDecl: string): string {
  const start = src.indexOf(decl);
  assert.ok(start !== -1, `missing declaration ${JSON.stringify(decl)}`);
  const end = src.indexOf(nextDecl, start + decl.length);
  assert.ok(end !== -1, `missing next declaration ${JSON.stringify(nextDecl)}`);
  return src.slice(start, end);
}

const END_CALL = 'if (liveCallActive) liveCallControlRef.current?.end();';

// --- N1: mid-call session switch / New Chat ends the call first --------

const newChatSpan = fnSpan(
  APP,
  'const handleNewChat = async () => {',
  'const handleSelectSession = async (id: string) => {',
);
check('N1: handleNewChat ends the live call before clearing the session', () => {
  assertPresent(newChatSpan, END_CALL, 'handleNewChat');
  assertOrder(newChatSpan, END_CALL, 'setCurrentSessionId(null);', 'handleNewChat');
});

const selectSpan = fnSpan(
  APP,
  'const handleSelectSession = async (id: string) => {',
  'const handleRestoreCheckpoint = async (cp: Checkpoint)',
);
check('N1: handleSelectSession ends the live call before switching', () => {
  assertPresent(selectSpan, END_CALL, 'handleSelectSession');
  assertOrder(selectSpan, END_CALL, 'setCurrentSessionId(session.id);', 'handleSelectSession');
  // Re-selecting the current session stays a no-op — the call keeps
  // running when the user taps the chat they are already in.
  assertPresent(selectSpan, 'if (id !== currentSessionId) {', 'handleSelectSession no-op guard');
});

const dashboardModalSpan = fnSpan(
  APP,
  'const dashboardModal = (',
  '// GENERAL ASSISTANT (2026-11-29)',
);
check('N1: Dashboard onSelectProject ends the live call before switching', () => {
  // CLI-H1: "Open project" routes through the full session load —
  // handleSelectSession ends the live call before switching (pinned by
  // the check above), so the Dashboard handler only has to delegate.
  assertPresent(dashboardModalSpan, 'void handleSelectSession(sid);', 'dashboardModal onSelectProject');
  assertPresent(selectSpan, END_CALL, 'handleSelectSession ends the call (Dashboard delegates to it)');
  assertOrder(selectSpan, END_CALL, 'setCurrentSessionId(session.id);', 'handleSelectSession (Dashboard path)');
});

// --- N1: session switching is disabled in the UI while live -----------

check('N1: App passes liveCallActive as sessionSwitchDisabled', () => {
  assert.strictEqual(
    (APP.match(/sessionSwitchDisabled=\{liveCallActive \|\| isApplyingTemplate \|\| isRestoringCheckpoint\}/g) ?? []).length,
    3,
    'Dashboard + both SidebarDrawer mounts must get sessionSwitchDisabled={liveCallActive || isApplyingTemplate || isRestoringCheckpoint} (P3-M3/M2)',
  );
});

check('N1: SidebarDrawer disables session switching while live', () => {
  assertPresent(DRAWER, 'sessionSwitchDisabled?: boolean;', 'SidebarDrawer props');
  assertPresent(DRAWER, 'disabled={sessionSwitchDisabled || actionBusyId !== null}', 'SidebarDrawer New Chat button');
  // Cloud-only rows render as a plain div (no switch button) and
  // their Continue button is disabled while live; local rows guard
  // the click handler itself.
  assertPresent(DRAWER, 'if (sessionSwitchDisabled || actionBusyId) return;', 'SidebarDrawer session row guard');
  assertPresent(DRAWER, 'disabled={continuingId === row.id || sessionSwitchDisabled || actionBusyId !== null}', 'SidebarDrawer cloud Continue disabled while live');
  assertPresent(DRAWER, "title={sessionSwitchDisabled ? 'End the live call to switch chats' : undefined}", 'SidebarDrawer disabled title');
});

check('N1: Dashboard disables session switching while live', () => {
  assertPresent(DASHBOARD, 'sessionSwitchDisabled?: boolean;', 'Dashboard props');
  assertPresent(DASHBOARD, 'disabled={sessionSwitchDisabled}', 'Dashboard project Open button');
  assertPresent(DASHBOARD, 'disabled={!selectedJob.sessionId || sessionSwitchDisabled}', 'Dashboard job Open buttons');
});

// --- N2: interim promotion on End / unexpected close -------------------

check('N2: LiveCallClient promotes interims on end() and on unexpected close', () => {
  assertPresent(LIVE_CALL, 'private promoteInterims(): void {', 'liveCall.ts promoteInterims');
  assertPresent(LIVE_CALL, 'this.promoteInterims();', 'liveCall.ts promotion call');
  const endSpan = fnSpan(LIVE_CALL, 'end(): void {', 'setMuted(muted: boolean): void {');
  assertPresent(endSpan, 'this.promoteInterims();', 'end() promotes the in-progress turn');
  const closeSpan = fnSpan(LIVE_CALL, 'private onLiveClose(): void {', 'private promoteInterims(): void {');
  assertPresent(closeSpan, 'this.promoteInterims();', 'onLiveClose() promotes the in-progress turn');
  assertPresent(LIVE_CALL, 'lastInterimUser', 'liveCall.ts tracks the last user interim');
  assertPresent(LIVE_CALL, 'lastInterimAssistant', 'liveCall.ts tracks the last assistant interim');
});

// --- N3 (SUPERSEDED 2026-12-05 by the server-lock removal, user order):
// ?token= is gone entirely — the server accepts the WS upgrade without
// a token and never sends 4401; the client never sends a token and
// fails fast if a 4401 ever arrives. ---------------------

check('N3 (lock removed): client still defines 4401; server no longer defines or sends it', () => {
  const clientCode = LIVE_CALL.match(/LIVE_UNAUTHENTICATED_CLOSE_CODE = (\d+)/)?.[1];
  assert.strictEqual(clientCode, '4401', 'client close code must stay 4401');
  assertAbsent(VOICE_LIVE, 'VOICE_LIVE_UNAUTHENTICATED_CLOSE_CODE', 'server must not define the 4401 code anymore');
  assertAbsent(VOICE_LIVE, 'export function checkVoiceLiveAuth', 'server must not define the token gate anymore');
  assertAbsent(VOICE_LIVE, 'checkVoiceLiveAuth(req)', 'server must not call the token gate anymore');
  assertPresent(VOICE_LIVE, 'SERVER LOCK REMOVED', 'voiceLive.ts must carry the lock-removed note');
});

check('N3 (lock removed): server accepts the upgrade without auth, never a 4401 close or a 401', () => {
  assertAbsent(VOICE_LIVE, 'ws.close(VOICE_LIVE_UNAUTHENTICATED_CLOSE_CODE', 'voiceLive.ts must not close with 4401 anymore');
  assertAbsent(VOICE_LIVE, "rejectUpgrade(socket, 401, 'Unauthorized'", 'voiceLive.ts must not 401 the voice upgrade');
  assertPresent(VOICE_LIVE, 'SERVER LOCK REMOVED', 'voiceLive.ts must carry the lock-removed note');
});

check('N3 (lock removed): client never sends a token; a 4401 fails fast with the pairing message', () => {
  assertPresent(LIVE_CALL, "buildLiveWsUrl(this.origin, '', this.conversationId)", 'connectOnce passes no token, ever');
  assertAbsent(LIVE_CALL, 'getServerToken()', 'liveCall.ts must not read a stored server token anymore');
  assertAbsent(LIVE_CALL, 'withToken', 'connectOnce must have no token-retry attempt anymore');
  assertPresent(LIVE_CALL, 'LIVE_AUTH_FAILED_MESSAGE', '4401 still fails fast with the pairing message');
});

// --- N4: one-chunk TTS prefetch ----------------------------------------

check('N4: speakReply prefetches exactly one chunk ahead', () => {
  assertPresent(TTS_PLAYER, 'let nextFetch: Promise<{ audioBase64: string; sampleRate: number }> | null = null;', 'voiceTtsPlayer.ts lookahead promise');
  assertPresent(TTS_PLAYER, 'nextFetch = fetchChunk(chunkIndex + 1);', 'voiceTtsPlayer.ts starts the next fetch while the current one plays');
  assertPresent(TTS_PLAYER, 'void nextFetch.catch(() => undefined);', 'voiceTtsPlayer.ts swallows the prefetch rejection until its turn');
});

// --- N5: dead server { type: 'text' } case is gone ----------------------

check("N5: server has no { type: 'text' } case and the contract no longer lists it", () => {
  assertAbsent(VOICE_LIVE, "case 'text': {", 'voiceLive.ts must not have a text case');
  assertAbsent(VOICE_LIVE, "typed fallback input", 'voiceLive.ts header must not promise a typed fallback');
  assertAbsent(LIVE_CALL, "'text'", 'liveCall.ts LiveClientMessage must have no text variant');
  assertPresent(VOICE_LIVE, 'R2 voice N5', 'voiceLive.ts must note why the text case is deliberately absent');
});

// --- N6: Whisper auto-detects; SpeechRecognition keeps bn-BD default ---

check('N6: transcribe route no longer forces language bn on Whisper', () => {
  assertAbsent(SERVER_TS, "form.append('language', 'bn');", 'server.ts transcribe route must not force bn');
  assertPresent(SERVER_TS, 'R2 voice N6', 'server.ts must note the Whisper auto-detect');
  assertPresent(VOICE_INPUT, "recog.lang = 'bn-BD';", 'VoiceInput keeps bn-BD as the SpeechRecognition default');
  assertPresent(VOICE_INPUT, 'R2 voice N6', 'VoiceInput must note the default/auto-detect split');
});

// --- N7: chunk size is the server cap; quota cost documented -----------

check('N7: TTS chunk size equals the server cap (fewer quota units per reply)', () => {
  assert.strictEqual(TTS_SPEAK_CHUNK_CHARS, MAX_TTS_CHARS, 'chunk size must use the full server cap');
  assert.strictEqual(TTS_SPEAK_CHUNK_CHARS, 5000, 'chunk size must be 5000');
  assert.strictEqual(splitSpeechChunks('a'.repeat(9000)).length, 2, 'a 9000-char reply costs 2 TTS units, not 3');
  assert.strictEqual(splitSpeechChunks('a'.repeat(12000)).length, 3, 'a 12000-char reply costs 3 TTS units');
});

check('N7: the per-chunk quota cost is documented honestly', () => {
  assertPresent(TTS_PLAYER, 'R2 voice N7', 'voiceTtsPlayer.ts must carry the N7 note');
  assertPresent(TTS_PLAYER, '10 RPD', 'voiceTtsPlayer.ts must name the 10 RPD limit');
  assertPresent(TTS_PLAYER, 'one TTS quota unit', 'voiceTtsPlayer.ts must state each chunk costs one quota unit');
});

console.log(`\nr2-voice-fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('failures:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
