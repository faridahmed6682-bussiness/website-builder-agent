// Round 3 voice fixes — pins for audit R3 findings R3-1–R3-4 (voice /
// live-call / TTS slice, base main 57b8192).
//
// Run: npx tsx server/agent/__tests__/test-r3-voice-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Mostly source pins (the R2 test-r2-voice-fixes.ts pattern) for wiring
// that has no headless runtime — App's up-front session creation and
// its threading through VoiceCall / GoogleAIStudioCoderView — plus a
// behavioural pin where a value can be driven headless: the client
// constructed with the ensured session id sends it as its first
// config message and on its WS URL. Behavioural proof for the server
// orphan-handle fix lives in test-voice-live.ts §14, for end-during-
// connect in test-live-call.ts §15, and for the TTS prefetch in
// test-live-call.ts §14 (R3-4 check).
//
//   R3-1 — a live call started with NO open session binds the
//          up-front-created session id, not the shared `default`
//          conversation (App.ensureLiveCallSession, same creation
//          handleSend does, called on the mic tap before the
//          LiveCallClient is constructed).
//   R3-2 — a connectLive resolving AFTER close() has its handle
//          closed at once instead of being stored (orphaned).
//   R3-3 — end() during connectOnce settles start()'s promise
//          instead of leaving it hanging forever.
//   R3-4 — the TTS prefetch for chunk N+1 starts only after chunk
//          N's fetch resolves, so a chunk-0 failure spends no
//          chunk-1 quota.

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LiveCallClient,
  type LiveCallAudio,
  type LiveCallState,
  type LiveSocket,
} from '../../../src/lib/liveCall.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../../../src');

function read(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}

const APP = read('App.tsx');
const CODER_VIEW = read('components/GoogleAIStudioCoderView.tsx');
const VOICE_CALL = read('components/VoiceCall.tsx');
const LIVE_CALL = read('lib/liveCall.ts');
const TTS_PLAYER = read('components/voiceTtsPlayer.ts');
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function assertPresent(haystack: string, needle: string, where: string): void {
  assert.ok(haystack.includes(needle), `${where} is missing ${JSON.stringify(needle)}`);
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

// --- R3-1: up-front session creation before the live client ----------
// NOTE: fnSpan calls live INSIDE the check() callbacks, not at module
// scope — a missing declaration must fail its own check, not crash
// the whole file before the other pins run.

check('R3-1: App creates the session up-front when none is open (handleSend pattern)', () => {
  const ensureSpan = fnSpan(
    APP,
    'const ensureLiveCallSession = (): string => {',
    'const handleSend = async',
  );
  assertPresent(ensureSpan, 'let sessionId = currentSessionIdRef.current;', 'ensureLiveCallSession reads the live session ref');
  assertPresent(ensureSpan, 'if (!sessionId) {', 'ensureLiveCallSession creates only when no session is open');
  assertPresent(ensureSpan, 'sessionId = newSessionId();', 'ensureLiveCallSession mints a fresh id');
  assertPresent(ensureSpan, 'setCurrentSessionId(sessionId);', 'ensureLiveCallSession opens the session in state');
  assertPresent(ensureSpan, 'currentSessionIdRef.current = sessionId;', 'ensureLiveCallSession mirrors the id into the ref');
  // Persistence now goes through saveSessionOrdered (per-session
  // write serialisation) wrapping the same immediate saveSession.
  assertPresent(ensureSpan, 'void saveSessionOrdered(createdId, async () => {', 'ensureLiveCallSession persists the session at once (ordered)');
  assertPresent(ensureSpan, 'await saveSession({', 'ensureLiveCallSession persists the session at once');
  assertPresent(ensureSpan, 'id: createdId,', 'ensureLiveCallSession persists under the created id');
  assertPresent(ensureSpan, 'return sessionId;', 'ensureLiveCallSession returns the bound id');
  assertOrder(ensureSpan, 'sessionId = newSessionId();', 'return sessionId;', 'ensureLiveCallSession creates before returning');
});

check('R3-1: App hands the ensure callback to both live-call mounts', () => {
  assertPresent(APP, 'onEnsureConversationId={ensureLiveCallSession}', 'fallback VoiceCall mount must get the ensure callback');
  assertPresent(APP, 'onEnsureLiveCallConversationId={ensureLiveCallSession}', 'CoderView mount must get the ensure callback');
});

check('R3-1: CoderView threads the ensure callback into its VoiceCall', () => {
  assertPresent(CODER_VIEW, 'onEnsureLiveCallConversationId?: () => string;', 'CoderView props must declare the ensure callback');
  assertPresent(CODER_VIEW, 'onEnsureConversationId={onEnsureLiveCallConversationId}', 'CoderView VoiceCall must get the ensure callback');
});

check('R3-1: VoiceCall binds the session BEFORE constructing the client', () => {
  const startCallSpan = fnSpan(
    VOICE_CALL,
    'const startCall = (): void => {',
    'const toggle = (): void => {',
  );
  assertPresent(startCallSpan, 'const boundConversationId = onEnsureConversationId?.() ?? conversationId;', 'startCall must resolve the bound id first');
  assertPresent(startCallSpan, 'new LiveCallClient({', 'startCall constructs the client');
  assertOrder(startCallSpan, 'onEnsureConversationId?.()', 'new LiveCallClient({', 'startCall must ensure the session before constructing the client');
  assertPresent(startCallSpan, '{ conversationId: boundConversationId }', 'the client must be constructed with the bound id');
});

// --- R3-2: late connectLive handle is closed, not stored --------------

check('R3-2: attemptConnect closes a handle that resolves after close()', () => {
  const thenSpan = VOICE_LIVE.slice(
    VOICE_LIVE.indexOf('.then((handle) => {'),
    VOICE_LIVE.indexOf('.catch((err: unknown) => {'),
  );
  assert.ok(thenSpan.length > 0, 'attemptConnect .then block must exist');
  assertPresent(thenSpan, 'if (this.isClosed()) {', 'the .then must check for a closed session');
  assertPresent(thenSpan, 'handle.close();', 'a late handle must be closed at once');
  assertOrder(thenSpan, 'handle.close();', 'this.liveHandle = handle;', 'the late close must precede any store');
});

// --- R3-3: end() during connect settles start() ------------------------

check('R3-3: connectOnce tracks its settle for closeSocket()', () => {
  assertPresent(LIVE_CALL, 'private pendingConnectSettle: ((ok: boolean) => void) | null = null;', 'liveCall.ts must track the pending connect settle');
  assertPresent(LIVE_CALL, 'this.pendingConnectSettle = settle;', 'connectOnce must register its settle');
});

check('R3-3: closeSocket() settles the pending connect with false', () => {
  const closeSpan = fnSpan(LIVE_CALL, 'private closeSocket(): void {', 'private detachSocket(socket: LiveSocket): void {');
  assertPresent(closeSpan, 'pendingSettle?.(false);', 'closeSocket must settle the pending connect');
  assertOrder(closeSpan, 'socket.onclose = null;', 'pendingSettle?.(false);', 'closeSocket must detach the handlers before settling, so the settle cannot re-enter them');
});

// --- R3-4: TTS prefetch starts after the current fetch resolves -------

check('R3-4: the next chunk is prefetched only after the current fetch resolves', () => {
  assertOrder(
    TTS_PLAYER,
    'const { audioBase64, sampleRate } = await fetchP;',
    'nextFetch = fetchChunk(chunkIndex + 1);',
    'speakReply must await the current chunk before starting the next fetch',
  );
  assertPresent(TTS_PLAYER, 'R3 voice R3-4', 'voiceTtsPlayer.ts must carry the R3-4 note');
});

// --- R3-1 behavioural: the ensured id rides the URL + first config ----

// Minimal fakes — only the surface LiveCallClient touches on the
// connect path (the full fakes live in test-live-call.ts).
class R3FakeSocket implements LiveSocket {
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  sent: string[] = [];
  closed = false;

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = 1;
    const handler = this.onopen;
    if (handler) handler(new Event('open'));
  }

  emitMessage(value: unknown): void {
    const data = typeof value === 'string' ? value : JSON.stringify(value);
    const handler = this.onmessage;
    if (handler) handler({ data } as unknown as MessageEvent);
  }
}

class R3FakeAudio implements LiveCallAudio {
  startMic(): Promise<void> {
    return Promise.resolve();
  }

  stopMic(): void {
    /* no-op */
  }

  playAudio(): void {
    /* no-op */
  }

  stopPlayback(): void {
    /* no-op */
  }
}

async function main(): Promise<void> {
  {
    const ensuredId = 'sess-live-ensured-1';
    const socket = new R3FakeSocket();
    const audio = new R3FakeAudio();
    let wsUrl = '';
    const states: LiveCallState[] = [];
    const client = new LiveCallClient(
      {
        onState: (s: LiveCallState) => {
          states.push(s);
        },
        onUserTranscript: () => undefined,
        onAssistantTranscript: () => undefined,
        onLevel: () => undefined,
        onError: () => undefined,
      },
      {
        audio,
        socketFactory: (url: string) => {
          wsUrl = url;
          return socket as unknown as WebSocket;
        },
        origin: 'https://example.onrender.com',
        conversationId: ensuredId,
        sleep: () => Promise.resolve(),
      },
    );
    const started = client.start();
    await sleep(10);
    socket.emitOpen();
    const config = socket.sent
      .map((s) => JSON.parse(s) as { type?: string; conversationId?: string })
      .find((m) => m.type === 'config');
    check('R3-1: the client sends the ensured session id as its first config message', () => {
      assert.deepStrictEqual(config, { type: 'config', conversationId: ensuredId });
    });
    check('R3-1: the ensured session id rides the WS URL, never the shared default', () => {
      assert.ok(wsUrl.includes('conversationId=' + ensuredId), 'WS URL must carry the ensured id, got ' + wsUrl);
      assert.ok(!wsUrl.includes('conversationId=default'), 'WS URL must not bind the shared default');
    });
    socket.emitMessage({ type: 'ready' });
    assert.strictEqual(await started, true, 'the call must still start with the ensured id');
    client.end();
    check('R3-1: the ensured-id call ends cleanly', () => {
      assert.strictEqual(client.currentState, 'idle');
      assert.strictEqual(socket.closed, true);
    });
  }

  console.log(`\nr3-voice-fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  if (failures.length > 0) {
    console.log('failures:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.log(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
