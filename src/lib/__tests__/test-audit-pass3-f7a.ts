// AUDIT PASS3 FIX F7a — regression pins for C12/C26.
// Run: npx tsx src/lib/__tests__/test-audit-pass3-f7a.ts
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sanitizePreviewErrorPayload,
  shouldRetrySynthesizedDir,
  isSafePreviewOpenUrl,
  appendCacheBuster,
  modelPrefMatches,
  modelPrefValue,
} from '../previewOpen.ts';
import { shouldApplyPendingText } from '../streamReattach.ts';
import { chatWithAI, parseTurnStatusSnapshot } from '../gemini.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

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

// C12-H1: buffered text for session A never applies to session B.
check('pending text session guard (C12-H1)', () => {
  assert.strictEqual(shouldApplyPendingText('a', 'a'), true);
  assert.strictEqual(shouldApplyPendingText('a', 'b'), false);
  assert.strictEqual(shouldApplyPendingText('a', null), false);
  assert.strictEqual(shouldApplyPendingText(null, 'a'), false);
  const app = read('src/App.tsx');
  assert.ok(app.includes('shouldApplyPendingText(sessionId, currentSessionIdRef.current)'));
  assert.ok((app.match(/clearPendingText\(\); \/\/ Pass3 C12-H1/g) ?? []).length >= 2);
});

// C26-H3: object line/col cannot crash render.
check('preview error payload sanitized (C26-H3)', () => {
  assert.deepStrictEqual(
    sanitizePreviewErrorPayload({ message: 'x', line: {}, col: [] }),
    { message: 'x' },
  );
  assert.deepStrictEqual(
    sanitizePreviewErrorPayload({ message: 'x', line: 3.9, col: 2, source: 'a.js' }),
    { message: 'x', source: 'a.js', line: 3, col: 2 },
  );
  assert.strictEqual(sanitizePreviewErrorPayload({ message: 1 }), null);
  assert.strictEqual(sanitizePreviewErrorPayload(null), null);
  const coder = read('src/components/GoogleAIStudioCoderView.tsx');
  assert.ok(coder.includes('sanitizePreviewErrorPayload(data.payload)'));
  assert.ok(!coder.includes('line: data.payload.line'));
});

// C26-H1: synthesized listing throttles retries.
check('synthesized dir retry throttle (C26-H1)', () => {
  assert.strictEqual(shouldRetrySynthesizedDir(1000, 2000, false), false);
  assert.strictEqual(shouldRetrySynthesizedDir(1000, 31_000, false), true);
  assert.strictEqual(shouldRetrySynthesizedDir(1000, 2000, true), true);
  assert.strictEqual(shouldRetrySynthesizedDir(undefined, 2000, false), true);
  const explorer = read('src/components/ArtifactsExplorer.tsx');
  assert.ok(explorer.includes('shouldRetrySynthesizedDir(synthesizedAtRef.current.get(key)'));
  assert.ok(!explorer.includes('}, [dirCache, sessionDirPrefix, sessionFiles]);'));
});

// C26-H2/H4 + M2 source pins (browser wiring).
check('restore lock/gen + editor clear + busy guards (C26-H2/H4/M2)', () => {
  const coder = read('src/components/GoogleAIStudioCoderView.tsx');
  assert.ok(coder.includes('explicitFileOpGenRef.current !== explicitGenAtStart || !acquireFileOp()'));
  assert.ok((coder.match(/clearEditorAfterRestore\(forSession\)/g) ?? []).length >= 3);
  assert.ok(coder.includes('clearAllArtifactDrafts(sessionId)'));
  assert.ok((coder.match(/isBusyRef\.current/g) ?? []).length >= 5);
  assert.ok(coder.includes('fileOperationBusy={fileOpBusy || isBusy}'));
});

// C12-M1/L2/L3 helpers.
check('preview open URL + cache buster (C12-L2/L3)', () => {
  const origin = 'https://example.com';
  assert.strictEqual(isSafePreviewOpenUrl('/projects/s1/index.html', origin), true);
  assert.strictEqual(isSafePreviewOpenUrl('javascript:alert(1)', origin), false);
  assert.strictEqual(isSafePreviewOpenUrl('https://evil.com/x', origin), false);
  assert.strictEqual(isSafePreviewOpenUrl('//evil.com/x', origin), false);
  assert.strictEqual(appendCacheBuster('/a?x=1#frag', 't', 5), '/a?x=1&t=5#frag');
  assert.strictEqual(appendCacheBuster('/a#frag', 'v', 2), '/a?v=2#frag');
  const app = read('src/App.tsx');
  assert.ok(app.includes('isSafeSessionPreviewUrl(candidate, sid, window.location.origin)'));
});

// C26-L5 composite identity.
check('model pref composite identity (C26-L5)', () => {
  assert.strictEqual(modelPrefValue('p1', 'm'), 'p1:m');
  assert.strictEqual(modelPrefMatches('p1:m', 'p1', 'm', true), true);
  assert.strictEqual(modelPrefMatches('p1:m', 'p2', 'm', false), false);
  assert.strictEqual(modelPrefMatches('m', 'p1', 'm', true), true);
  assert.strictEqual(modelPrefMatches('m', 'p2', 'm', false), false);
});

// C12-L1 snapshot narrowing.
check('snapshot empty keyInfo/questions dropped (C12-L1)', () => {
  const snap = parseTurnStatusSnapshot({
    exists: true, turnId: 't1', sessionId: 's1', status: 'done',
    startedAt: 1, updatedAt: 2, keyInfo: {},
    pendingQuestion: { questionId: 'q1', questions: [{ question: 'x', options: [] }] },
  });
  assert.ok(snap);
  assert.strictEqual(snap.keyInfo, undefined);
  assert.strictEqual(snap.pendingQuestion, undefined);
});

const originalFetch = globalThis.fetch;
function mockSse(body: string): void {
  globalThis.fetch = (async () => new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })) as typeof fetch;
}
async function runChat(onText: (t: string, img?: string, imgs?: string[]) => void): Promise<void> {
  await chatWithAI(
    [{ role: 'user', parts: [{ text: 'hi' }] }],
    onText,
    () => undefined,
    'coding',
    () => undefined,
    () => undefined,
    's1',
  );
}

// C12-L6: done fullText '' clears stale partial; multi-line data joins.
await checkAsync('done empty fullText + multiline data (C12-L6)', async () => {
  try {
    let text = 'unset';
    mockSse(
      'data: {"type":"turn_started","turnId":"t1"}\n\n'
      + 'data: {"type":"text","text":"partial"}\n\n'
      + 'data: {"type":"done",\ndata: "fullText":""}\n\n',
    );
    await runChat((t) => { text = t; });
    assert.strictEqual(text, '');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// C12-M5: live imageUrls capped at 12.
await checkAsync('live imageUrls capped (C12-M5)', async () => {
  try {
    let count = 0;
    const events = ['data: {"type":"turn_started","turnId":"t1"}'];
    for (let i = 0; i < 15; i++) {
      events.push(`data: {"type":"image","imageUrl":"/generated/${String(i)}.png"}`); // Pass5 M5 allowlisted origin
    }
    events.push('data: {"type":"done","fullText":"ok"}', '');
    mockSse(events.join('\n\n'));
    await runChat((_t, _img, imgs) => { count = imgs?.length ?? 0; });
    assert.strictEqual(count, 12);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// C12-M4: resync with no known turnId adopts nothing.
await checkAsync('resync without turnId adopts nothing (C12-M4)', async () => {
  try {
    let calls = 0;
    let text = '';
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response([
          'data: {"type":"stream_gap","reason":"backpressure"}',
          'data: {"type":"done","fullText":"mine"}',
          '',
        ].join('\n\n'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({
        exists: true, turnId: 'other-turn', sessionId: 's1', status: 'done',
        startedAt: 1, updatedAt: 2, committedText: 'foreign',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    await runChat((t) => { text = t; });
    assert.strictEqual(text, 'mine');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// C12-M2: queued wait has a ceiling.
await checkAsync('queued attach ceiling (C12-M2)', async () => {
  try {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes('/stream')) return new Response(null, { status: 202 });
      return new Response(JSON.stringify({
        exists: true, turnId: 't1', sessionId: 's1', status: 'running',
        startedAt: 1, updatedAt: 2, detachedJob: { queued: true },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    const { attachToRunningTurn } = await import('../gemini.ts');
    await assert.rejects(
      attachToRunningTurn('s1', {
        onUpdateText: () => undefined,
        onAction: () => undefined,
        onRotateKey: () => undefined,
        onPreviewReady: () => undefined,
      }, { queuedWaitMaxMs: 1 }),
      (err: unknown) => (err as { isStreamBreak?: boolean }).isStreamBreak === true,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

console.log(`\n${passed} passed`);
