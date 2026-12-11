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
  cloudPullAction,
  isTurnRunningForCloudSync,
  mergeDeferredCloudPull,
  sendBlockedMessage,
  templateFailureNote,
} from '../../../src/lib/frontendCore';
import type { ChatSession } from '../../../src/lib/db';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const app = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf-8');
const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf-8');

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

await queueChecks();
console.log(`\ntest-frontend-core-s24: ${passed} checks passed`);
