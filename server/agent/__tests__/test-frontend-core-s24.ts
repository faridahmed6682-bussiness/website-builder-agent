// R2 Pass-2 Slice 24 (frontend core) regression pins.
// Pure helpers live in src/lib/frontendCore.ts so this suite can drive
// them directly; the App.tsx / index.html wiring is pinned statically
// (no DOM harness exists for App).
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BoundedCache,
  CoalescingSessionSaveQueue,
  MAX_IMAGE_ATTACH_BYTES,
  PendingCloudPullStore,
  base64FromDataUrl,
  checkpointRestoreBlockedMessage,
  cloudPullAction,
  fileWriteSucceeded,
  hydrateServerTurnMessages,
  imageAttachSizeError,
  isTurnRunningForCloudSync,
  jobsArrayFromResponse,
  mergeDeferredCloudPull,
  scaledImageDimensions,
  sendBlockedMessage,
  shouldDeferCloudPull,
  templateFailureNote,
} from '../../../src/lib/frontendCore';
import type { ChatSession } from '../../../src/lib/db';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const app = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf-8');
const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf-8');
const secretsManager = fs.readFileSync(path.join(ROOT, 'src/lib/secretsManager.ts'), 'utf-8');

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}
async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

// M2: an older cloud copy must never roll back a newer local session,
// even when local projectFiles is missing (plain-HTML sessions).
check('M2 cloudPullAction timestamp rules', () => {
  assert.strictEqual(cloudPullAction(null, 100, true), 'full');
  assert.strictEqual(cloudPullAction({ updatedAt: 200, hasProjectFiles: false }, 100, true), 'none');
  assert.strictEqual(cloudPullAction({ updatedAt: 200, hasProjectFiles: false }, 300, false), 'full');
  // Same age, local missing project files: merge ONLY the files.
  assert.strictEqual(cloudPullAction({ updatedAt: 200, hasProjectFiles: false }, 200, true), 'projectFilesOnly');
  assert.strictEqual(cloudPullAction({ updatedAt: 200, hasProjectFiles: true }, 200, true), 'none');
  assert.strictEqual(cloudPullAction({ updatedAt: 200, hasProjectFiles: false }, 200, false), 'none');
});

// M1(4): re-attach / status-poll states count as turn-running.
check('M1 isTurnRunningForCloudSync covers re-attach states', () => {
  const idle = { isSending: false, isLoading: false, reattachPending: false, statusPollActive: false };
  assert.strictEqual(isTurnRunningForCloudSync(idle), false);
  assert.strictEqual(isTurnRunningForCloudSync({ ...idle, isSending: true }), true);
  assert.strictEqual(isTurnRunningForCloudSync({ ...idle, isLoading: true }), true);
  assert.strictEqual(isTurnRunningForCloudSync({ ...idle, reattachPending: true }), true);
  assert.strictEqual(isTurnRunningForCloudSync({ ...idle, statusPollActive: true }), true);
});

// M1(3): deferred merge carries the full pulled session; fields the
// just-finished turn changed locally win over the pulled copy.
check('M1 mergeDeferredCloudPull full-session merge', () => {
  const baseline: ChatSession = {
    id: 's1', title: 'Old', createdAt: 1, updatedAt: 100,
    messages: [{ role: 'user', parts: [{ text: 'a' }] }],
    mode: 'general', generatedHtml: '<old/>', previewUrl: '/old',
    modifiedFiles: ['old.html'], actionSteps: [],
  };
  const pulled: ChatSession = {
    ...baseline, title: 'Cloud title', updatedAt: 200, mode: 'coding',
    generatedHtml: '<cloud/>', previewUrl: '/cloud',
    modifiedFiles: ['cloud.html'],
    projectFiles: {
      exists: true, isReactProject: false, dependencies: {},
      files: { 'index.html': '<cloud/>' }, filePaths: ['index.html'],
    },
  };
  // Local turn changed generatedHtml + modifiedFiles, nothing else.
  const local: ChatSession = {
    ...baseline, updatedAt: 300, generatedHtml: '<turn/>',
    modifiedFiles: ['old.html', 'turn.html'],
  };
  const mergedMessages = [{ role: 'user', parts: [{ text: 'a' }] }, { role: 'model', parts: [{ text: 'b' }] }];
  const merged = mergeDeferredCloudPull(local, pulled, baseline, mergedMessages);
  assert.deepStrictEqual(merged.messages, mergedMessages);
  assert.strictEqual(merged.title, 'Cloud title');
  assert.strictEqual(merged.mode, 'coding');
  assert.strictEqual(merged.previewUrl, '/cloud');
  assert.deepStrictEqual(merged.projectFiles, pulled.projectFiles);
  assert.strictEqual(merged.generatedHtml, '<turn/>', 'turn-changed html wins');
  assert.deepStrictEqual(
    [...(merged.modifiedFiles ?? [])].sort(),
    ['cloud.html', 'old.html', 'turn.html'],
    'modifiedFiles union',
  );
  assert.strictEqual(merged.updatedAt, 300);
});

// M5: chunk saves coalesce to the newest pending snapshot; a finalize
// (superseding) save drops queued chunk saves instead of waiting.
async function queueChecks(): Promise<void> {
  await checkAsync('M5 coalescing queue replaces pending chunk saves', async () => {
    const q = new CoalescingSessionSaveQueue();
    const ran: string[] = [];
    let releaseFirst: () => void = () => {};
    const first = q.enqueue('s', async () => {
      await new Promise<void>((r) => { releaseFirst = r; });
      ran.push('first');
    });
    void q.enqueue('s', async () => { ran.push('chunk1'); }, { coalesceKey: 'chunk' });
    void q.enqueue('s', async () => { ran.push('chunk2'); }, { coalesceKey: 'chunk' });
    releaseFirst();
    await first;
    await q.whenIdle('s');
    assert.deepStrictEqual(ran, ['first', 'chunk2']);
  });
  await checkAsync('M5 superseding save drops queued chunk saves, keeps order', async () => {
    const q = new CoalescingSessionSaveQueue();
    const ran: string[] = [];
    let releaseFirst: () => void = () => {};
    const first = q.enqueue('s', async () => {
      await new Promise<void>((r) => { releaseFirst = r; });
      ran.push('first');
    });
    void q.enqueue('s', async () => { ran.push('chunk'); }, { coalesceKey: 'chunk' });
    void q.enqueue('s', async () => { ran.push('ordered'); });
    void q.enqueue('s', async () => { ran.push('finalize'); }, { supersedeCoalesced: true });
    releaseFirst();
    await first;
    await q.whenIdle('s');
    assert.deepStrictEqual(ran, ['first', 'ordered', 'finalize']);
  });
  await checkAsync('M5 queue is per-session and failure-isolated', async () => {
    const q = new CoalescingSessionSaveQueue();
    const ran: string[] = [];
    void q.enqueue('a', async () => { throw new Error('boom'); });
    void q.enqueue('a', async () => { ran.push('a2'); });
    void q.enqueue('b', async () => { ran.push('b1'); });
    await q.whenIdle('a');
    await q.whenIdle('b');
    assert.deepStrictEqual(ran.sort(), ['a2', 'b1']);
  });
}

// L5: bounded cache evicts oldest, get promotes.
check('L5 BoundedCache eviction + promotion', () => {
  const c = new BoundedCache<string, number>(2);
  c.set('a', 1); c.set('b', 2);
  assert.strictEqual(c.get('a'), 1);
  c.set('c', 3);
  assert.strictEqual(c.get('b'), undefined);
  assert.strictEqual(c.get('a'), 1);
  assert.strictEqual(c.get('c'), 3);
  c.delete('a');
  assert.strictEqual(c.get('a'), undefined);
});

// M4/L2: blocked reasons are visible messages, never silent drops.
check('M4/L2 sendBlockedMessage', () => {
  const idle = { liveCallActive: false, workRunning: false, cooldownSeconds: 0, applyingTemplate: false };
  assert.strictEqual(sendBlockedMessage(idle), null);
  assert.match(sendBlockedMessage({ ...idle, liveCallActive: true }) ?? '', /live call/i);
  assert.match(sendBlockedMessage({ ...idle, workRunning: true }) ?? '', /running/i);
  assert.match(sendBlockedMessage({ ...idle, cooldownSeconds: 12 }) ?? '', /12s/);
  assert.match(sendBlockedMessage({ ...idle, applyingTemplate: true }) ?? '', /template/i);
});

// M3: partial template writes are reported, not claimed as success.
check('M3 templateFailureNote', () => {
  assert.strictEqual(templateFailureNote([]), null);
  const note = templateFailureNote(['about.html', 'shop.html']) ?? '';
  assert.match(note, /about\.html/);
  assert.match(note, /shop\.html/);
});


// ---- R2 Pass-3 Slice 24 ----
// P3-M1: deferral is per-session (detached turn on a non-current
// session defers), pending pulls are keyed by session + account.
check('P3-M1 shouldDeferCloudPull covers detached sessions', () => {
  const base = { sessionId: 'a', currentSessionId: 'b', turnRunning: false, liveTurnSessionIds: new Set<string>() };
  assert.strictEqual(shouldDeferCloudPull(base), false);
  assert.strictEqual(shouldDeferCloudPull({ ...base, liveTurnSessionIds: new Set(['a']) }), true, 'detached turn on a defers');
  assert.strictEqual(shouldDeferCloudPull({ ...base, liveTurnSessionIds: new Set(['b']) }), false);
  assert.strictEqual(shouldDeferCloudPull({ ...base, currentSessionId: 'a', turnRunning: true }), true);
  assert.strictEqual(shouldDeferCloudPull({ ...base, currentSessionId: 'a', turnRunning: false }), false);
});
check('P3-M1 PendingCloudPullStore keyed by session+account', () => {
  const store = new PendingCloudPullStore();
  const sess = (id: string): ChatSession => ({ id, title: id, createdAt: 1, updatedAt: 2, messages: [] });
  store.set({ session: sess('a'), baseline: null, accountId: 'u1' });
  store.set({ session: sess('b'), baseline: null, accountId: 'u1' });
  assert.strictEqual(store.size, 2, 'second pull does not overwrite the first session');
  assert.strictEqual(store.get('a', 'u2'), undefined, 'other account cannot consume');
  assert.strictEqual(store.size, 1, 'mismatched entry dropped');
  store.set({ session: sess('c'), baseline: null, accountId: 'u1' });
  store.clearForAccount(null);
  assert.strictEqual(store.size, 0, 'sign-out clears all pending pulls');
  store.set({ session: sess('d'), baseline: null, accountId: 'u1' });
  store.set({ session: sess('e'), baseline: null, accountId: 'u2' });
  store.clearForAccount('u2');
  assert.strictEqual(store.peek('d'), undefined);
  assert.ok(store.peek('e'));
});
check('P3-M1 mergeDeferredCloudPull baseline-null keeps turn-written fields', () => {
  const pulled: ChatSession = {
    id: 's1', title: 'Cloud', createdAt: 1, updatedAt: 200, messages: [],
    generatedHtml: '<cloud/>', previewUrl: '/cloud', mode: 'coding',
    projectFiles: { exists: true, isReactProject: false, dependencies: {}, files: { 'index.html': '<cloud/>' }, filePaths: ['index.html'] },
  };
  const local: ChatSession = {
    id: 's1', title: 'Turn title', createdAt: 1, updatedAt: 300, messages: [],
    generatedHtml: '<turn/>', previewUrl: '/turn',
  };
  const merged = mergeDeferredCloudPull(local, pulled, null, []);
  assert.strictEqual(merged.generatedHtml, '<turn/>');
  assert.strictEqual(merged.previewUrl, '/turn');
  assert.strictEqual(merged.title, 'Turn title');
  assert.deepStrictEqual(merged.projectFiles, pulled.projectFiles, 'pulled fills what local lacks');
  assert.strictEqual(merged.mode, 'coding');
});
// P3-M2: restore refuses while work/call/template runs.
check('P3-M2 checkpointRestoreBlockedMessage', () => {
  const idle = { workRunning: false, liveCallActive: false, applyingTemplate: false, jobStateUnknown: false };
  assert.strictEqual(checkpointRestoreBlockedMessage(idle), null);
  assert.match(checkpointRestoreBlockedMessage({ ...idle, workRunning: true }) ?? '', /running/i);
  assert.match(checkpointRestoreBlockedMessage({ ...idle, liveCallActive: true }) ?? '', /live call/i);
  assert.match(checkpointRestoreBlockedMessage({ ...idle, applyingTemplate: true }) ?? '', /template/i);
  assert.match(checkpointRestoreBlockedMessage({ ...idle, jobStateUnknown: true }) ?? '', /checking/i);
});
// P3-L1: malformed jobs body is not "no job".
check('P3-L1 jobsArrayFromResponse', () => {
  assert.deepStrictEqual(jobsArrayFromResponse({ jobs: [{ id: 'j' }] }), [{ id: 'j' }]);
  assert.deepStrictEqual(jobsArrayFromResponse({ jobs: [] }), []);
  assert.strictEqual(jobsArrayFromResponse({}), null);
  assert.strictEqual(jobsArrayFromResponse({ jobs: 'x' }), null);
  assert.strictEqual(jobsArrayFromResponse(null), null);
  assert.strictEqual(jobsArrayFromResponse([]), null);
});
// P3-L3: file-write success requires the body flag.
check('P3-L3 fileWriteSucceeded', () => {
  assert.strictEqual(fileWriteSucceeded(true, { success: true }), true);
  assert.strictEqual(fileWriteSucceeded(true, { success: false }), false);
  assert.strictEqual(fileWriteSucceeded(true, {}), false);
  assert.strictEqual(fileWriteSucceeded(false, { success: true }), false);
  assert.strictEqual(fileWriteSucceeded(true, null), false);
});
// P3-L5: hydration appends unrepresented prompt/text, replaces
// error/stopped bubbles on done, dedupes represented ones.
check('P3-L5 hydrateServerTurnMessages', () => {
  type M = { role: 'user' | 'model'; parts: { text: string }[]; isFinished?: boolean; isError?: boolean };
  const mkUser = (text: string): M => ({ role: 'user', parts: [{ text }] });
  const mkModel = (text: string, finished: boolean): M => ({ role: 'model', parts: [{ text }], isFinished: finished });
  const prev: M[] = [mkUser('old q'), { ...mkModel('old a', true) }];
  const cross = hydrateServerTurnMessages(prev, 'new q', 'new a', true, mkUser, mkModel);
  assert.deepStrictEqual(cross.map((m) => m.parts[0].text), ['old q', 'old a', 'new q', 'new a']);
  const errPrev: M[] = [mkUser('q'), { role: 'model', parts: [{ text: 'boom' }], isFinished: true, isError: true }];
  const replaced = hydrateServerTurnMessages(errPrev, 'q', 'real a', true, mkUser, mkModel);
  assert.deepStrictEqual(replaced.map((m) => m.parts[0].text), ['q', 'real a']);
  assert.strictEqual(replaced[1].isError, undefined);
  const stopped: M[] = [mkUser('q'), mkModel('⏹ Turn stopped.', true)];
  assert.deepStrictEqual(
    hydrateServerTurnMessages(stopped, 'q', 'real a', true, mkUser, mkModel).map((m) => m.parts[0].text),
    ['q', 'real a'],
  );
  const done: M[] = [mkUser('q'), mkModel('a', true)];
  assert.deepStrictEqual(hydrateServerTurnMessages(done, 'q', 'a', true, mkUser, mkModel), done, 'represented turn unchanged');
  const running = hydrateServerTurnMessages(prev, 'new q', 'partial', false, mkUser, mkModel);
  assert.deepStrictEqual(running.map((m) => m.parts[0].text), ['old q', 'old a', 'new q', 'partial']);
  assert.strictEqual(running[3].isFinished, false);
  // A repeated prompt from an earlier turn must not suppress the new one.
  const repeated = hydrateServerTurnMessages([mkUser('same'), mkModel('a1', true)], 'same', 'a2', true, mkUser, mkModel);
  assert.deepStrictEqual(repeated.map((m) => m.parts[0].text), ['same', 'a1', 'same', 'a2']);
});
// P3-L6: image attach caps + dimension/data-url guards.
check('P3-L6 image attach guards', () => {
  assert.strictEqual(imageAttachSizeError(1024), null);
  assert.ok(imageAttachSizeError(MAX_IMAGE_ATTACH_BYTES + 1));
  assert.strictEqual(scaledImageDimensions(0, 100), null);
  assert.strictEqual(scaledImageDimensions(100, 0), null);
  assert.deepStrictEqual(scaledImageDimensions(2048, 1024), { width: 1024, height: 512 });
  assert.deepStrictEqual(scaledImageDimensions(100, 50), { width: 100, height: 50 });
  assert.strictEqual(base64FromDataUrl('data:image/jpeg;base64,QUJD'), 'QUJD');
  assert.strictEqual(base64FromDataUrl('data:,,'), null);
  assert.strictEqual(base64FromDataUrl('no-comma'), null);
});

// ---- Static wiring pins (App.tsx / index.html) ----
check('M1 merge UI apply is session-guarded', () => {
  assert.match(app, /sessionId === currentSessionIdRef\.current/);
  assert.ok(!app.includes('setMessages(toChatMessages(merged));'), 'unguarded merge setMessages removed');
});
check('M3 template guard + failed-file tracking', () => {
  assert.match(app, /isApplyingTemplateRef/);
  assert.match(app, /failedPaths/);
  assert.match(app, /templateFailureNote\(failedPaths\)/);
});
check('M4 live-call guards', () => {
  assert.match(app, /liveCallDisabled=\{cooldown > 0 \|\| isWorkRunning/);
  assert.match(app, /disabled=\{cooldown > 0 \|\| isWorkRunning/);
});
check('L1 ordered writers', () => {
  // No unordered read-modify-write save sites remain in App.
  assert.ok(!/void getSession\(/.test(app), 'void getSession(...).then(save) sites removed');
  assert.ok(!/getSession\(sessionId\)\.then/.test(app), 'send-start save ordered');
});
check('L3 mode + coder settings persistence', () => {
  assert.match(app, /mode: activeMode,\n\s+updatedAt: Date\.now\(\),\n\s+\}\);/);
  assert.match(app, /nexus_coder_settings_v1/);
});
check('L4 refreshRunningJob sequence + ok guard', () => {
  assert.match(app, /runningJobSeqRef/);
  assert.match(app, /if \(!r\.ok\)/);
});
check('L5 project-files cache is read + bounded', () => {
  assert.match(app, /projectFilesBySessionRef\.current\.get\(/);
  assert.match(app, /new BoundedCache/);
});
check('L6 mobile composer', () => {
  assert.match(app, /h-dvh/);
  assert.match(app, /isComposing/);
  assert.match(indexHtml, /interactive-widget=resizes-content/);
  assert.match(indexHtml, /viewport-fit=cover/);
});
check('L7 accessibility', () => {
  assert.match(indexHtml, /lang="bn"/);
  assert.match(app, /aria-haspopup="menu"/);
  assert.match(app, /aria-expanded=\{showModeMenu\}/);
  assert.match(app, /role="alert"/);
  assert.match(app, /aria-pressed=\{previewTab === 'canvas'\}/);
  assert.match(app, /aria-live="polite"/);
});


check('P3-M1 cloud pull re-reads local + defers per session + account-keyed', () => {
  assert.match(app, /shouldDeferCloudPull\(/);
  assert.match(app, /liveTurnSessionIdsRef/);
  assert.match(app, /PendingCloudPullStore/);
  assert.match(app, /clearForAccount\(/);
  assert.ok(!app.includes('pendingCloudPullRef.current = { session: full'), 'single-slot pending pull removed');
  // Fresh local read inside the ordered write, not only the snapshot.
  assert.match(app, /const freshLocal = await getSession\(full\.id\)/);
  // Merge re-checks turn-running immediately before UI apply.
  assert.match(app, /const turnRunningNow = turnRunningForSession\(sessionId\)/);
  // isLoading ref is synchronous.
  assert.match(app, /const setIsLoadingSync = /);
  assert.ok(!app.includes('useEffect(() => { isLoadingRef.current = isLoading; }'), 'effect-lagged isLoadingRef removed');
});
check('P3-M2 checkpoint restore guarded', () => {
  assert.match(app, /checkpointRestoreBlockedMessage\(/);
  assert.match(app, /cp\.id !== currentSessionIdRef\.current/);
});
check('P3-M3 drawer/dashboard disabled during template apply; mode preserved', () => {
  const wires = app.split('sessionSwitchDisabled={liveCallActive || isApplyingTemplate || isRestoringCheckpoint}').length - 1;
  assert.strictEqual(wires, 3, `expected 3 sessionSwitchDisabled wires, got ${String(wires)}`);
  assert.ok(!app.includes('sessionSwitchDisabled={liveCallActive}'), 'live-call-only wire removed');
  assert.match(app, /mode: sess\?\.mode \?\? activeMode/);
});
check('P3-M4 local-keys restore re-probes sign-in', () => {
  assert.match(app, /googleAuthUserRef/);
  assert.match(app, /restoreServerKeysFromLocal\(\{ isSignedIn: \(\) => googleAuthUserRef\.current !== null \}\)/);
  assert.match(secretsManager, /isSignedIn\?: \(\) => boolean/);
  const probes = secretsManager.split('opts?.isSignedIn?.()').length - 1;
  assert.ok(probes >= 3, `expected >=3 live sign-in probes in restore, got ${String(probes)}`);
});
check('P3-M5 attach requires exact current session', () => {
  assert.match(app, /if \(currentSessionIdRef\.current !== sessionId\) return;/);
  assert.ok(!app.includes('if (currentSessionIdRef.current && currentSessionIdRef.current !== sessionId) return;'));
});
check('P3-M6 New Chat sequence re-check after refresh', () => {
  assert.match(app, /const newChatSeq = \+\+sessionSelectSeqRef\.current;/);
  assert.match(app, /if \(newChatSeq !== sessionSelectSeqRef\.current\) return;/);
});
check('P3-L1 unknown job state blocks work; malformed jobs keep state', () => {
  assert.match(app, /jobStateUnknownRef/);
  assert.match(app, /jobsArrayFromResponse\(d\)/);
  assert.match(app, /isBackgroundJobRunning=\{runningJob !== null \|\| jobStateUnknown !== null\}/);
});
check('P3-L2 template/restore clear stale projectFiles', () => {
  const clears = app.split('projectFilesBySessionRef.current.delete(sessionId)').length - 1
    + (app.split('projectFilesBySessionRef.current.delete(cp.id)').length - 1);
  assert.ok(clears >= 2, 'cache cleared on template + restore');
  assert.match(app, /projectFiles: undefined/);
});
check('P3-L3 restore requires file-write success flag', () => {
  const uses = app.split('fileWriteSucceeded(').length - 1;
  assert.ok(uses >= 2, `expected entry+sub-page checks, got ${String(uses)}`);
});
check('P3-L4 textarea composer + safe area + scroll reset', () => {
  assert.match(app, /<textarea/);
  assert.match(app, /env\(safe-area-inset-bottom\)/);
  assert.match(app, /nearBottomRef\.current = true;/);
  assert.match(app, /onTouchStart=\{\(\) => \{ programmaticScrollRef\.current = false; \}\}/);
  assert.match(app, /rows=\{1\}/);
});
check('P3-L5 hydration helper + kick not dead after settle', () => {
  assert.match(app, /hydrateServerTurnMessages\(/);
  assert.ok(!app.includes('if (turnSettledRef.current !== null) return;\n    if (reattachPendingRef.current'), 'kick settled guard removed');
});
check('P3-L6 image attach guards wired', () => {
  assert.match(app, /imageAttachSizeError\(file\.size\)/);
  assert.match(app, /scaledImageDimensions\((w, h|headerDims\.width, headerDims\.height)\)/);
  assert.match(app, /base64FromDataUrl\(dataUrl\)/);
});
check('P3-L7 mode persistence no-session + updatedAt + cloud sync', () => {
  assert.match(app, /nexus_active_mode_v1/);
  assert.match(app, /const updated = \{ \.\.\.sess, mode, updatedAt: Date\.now\(\) \};/);
  assert.match(app, /syncSessionToCloud\(updated\)/);
});

await queueChecks();
console.log(`\ntest-frontend-core-s24: ${passed} checks passed`);
