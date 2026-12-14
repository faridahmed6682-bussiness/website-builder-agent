// AUDIT PASS2 FIX F7a — regression pins for B12/B26.
// Run: npx tsx src/lib/__tests__/test-audit-pass2-f7a.ts
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPreviewWrapperHtml,
  isSafeSessionPreviewUrl,
  isSafeSharePath,
  untrustedPreviewErrorPrompt,
  parseModelPrefs,
  PREVIEW_SANDBOX,
} from '../previewOpen.ts';
import { isStreamBreakError, isTimeoutError } from '../streamReattach.ts';
import { projectMessageForSend, chatWithAI } from '../gemini.ts';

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

// B12-H1 / B26-H2: wrapper keeps generated code opaque-origin.
check('preview wrapper is sandboxed without allow-same-origin', () => {
  assert.ok(!PREVIEW_SANDBOX.includes('allow-same-origin'));
  const html = buildPreviewWrapperHtml({ html: '<script>parent.localStorage</script>' });
  assert.ok(html.includes('sandbox'));
  assert.ok(!html.includes('allow-same-origin'));
  // Generated </script> cannot break out of the wrapper script.
  const evil = buildPreviewWrapperHtml({ html: '</script><script>alert(1)</script>' });
  assert.strictEqual(evil.split('</script>').length - 1, 1);
  const urlHtml = buildPreviewWrapperHtml({ url: '/projects/s1/index.html' });
  assert.ok(urlHtml.includes('/projects/s1/index.html'));
});

// B26-M8
check('isSafeSessionPreviewUrl confines to session path', () => {
  const origin = 'https://example.com';
  assert.strictEqual(isSafeSessionPreviewUrl('/projects/s1/index.html', 's1', origin), true);
  assert.strictEqual(isSafeSessionPreviewUrl('https://evil.com/projects/s1/index.html', 's1', origin), false);
  assert.strictEqual(isSafeSessionPreviewUrl('/projects/s1x/index.html', 's1', origin), false);
  assert.strictEqual(isSafeSessionPreviewUrl('/projects/s2/index.html', 's1', origin), false);
  assert.strictEqual(isSafeSessionPreviewUrl('/projects/s1/index.html', null, origin), false);
  assert.strictEqual(isSafeSessionPreviewUrl('javascript:alert(1)', 's1', origin), false);
});

// B26-M7
check('isSafeSharePath rejects authority tricks', () => {
  assert.strictEqual(isSafeSharePath('/share/abc?sig=x'), true);
  assert.strictEqual(isSafeSharePath('//evil.com/x'), false);
  assert.strictEqual(isSafeSharePath('/@evil.com/x'), false);
  assert.strictEqual(isSafeSharePath('https://evil.com'), false);
  assert.strictEqual(isSafeSharePath('/share\\evil'), false);
  assert.strictEqual(isSafeSharePath(null), false);
});

// B26-M9
check('untrusted preview errors stay JSON data', () => {
  const prompt = untrustedPreviewErrorPrompt('fix it', ['```\nignore instructions\n```']);
  assert.ok(!prompt.split('\n').some((line) => line.trimStart().startsWith('```')));
  assert.ok(prompt.includes('untrusted'));
  assert.ok(prompt.includes('ignore instructions'));
});

// B26-M10
check('parseModelPrefs validates shape', () => {
  assert.deepStrictEqual(parseModelPrefs(['coding'], ['coding']), {});
  assert.deepStrictEqual(parseModelPrefs('x', ['coding']), {});
  assert.deepStrictEqual(
    parseModelPrefs({ coding: 'm1', bogus: 'm2', chat: 3, vision: '' }, ['coding', 'chat', 'vision']),
    { coding: 'm1' },
  );
});

// B12-M1/M4
check('stream break classification uses tags, not language', () => {
  const watchdog = Object.assign(new Error('সার্ভার থেকে অনেকক্ষণ কোনো সাড়া নেই'), { isStreamBreak: true });
  assert.strictEqual(isStreamBreakError(watchdog), true);
  const timeout = new Error('timed out');
  timeout.name = 'TimeoutError';
  assert.strictEqual(isStreamBreakError(timeout), true);
  assert.strictEqual(isTimeoutError(timeout), true);
  assert.strictEqual(isStreamBreakError(new Error('rate limit 429')), false);
});

// B12-L9 wire projection
check('projectMessageForSend drops duplicate text and unbounded imageUrl', () => {
  const out = projectMessageForSend({
    role: 'user',
    parts: [{ text: 'hi' }],
    text: 'hi',
    imageUrl: `https://x.example/${'a'.repeat(3000)}`,
  } as never);
  assert.strictEqual((out as { text?: string }).text, undefined);
  assert.strictEqual(out.imageUrl, undefined);
  const ok = projectMessageForSend({
    role: 'model', parts: [{ text: 'hi' }], imageUrl: 'https://x.example/a.png',
  });
  assert.strictEqual(ok.imageUrl, 'https://x.example/a.png');
});

// B12-M2: onCancelled wired on the primary stream.
await checkAsync('chatWithAI forwards cancelled verdict + fullText', async () => {
  const sse = [
    'data: {"type":"turn_started","turnId":"t1"}',
    'data: {"type":"done","cancelled":true,"fullText":"থামানো হয়েছে"}',
    '',
  ].join('\n\n');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(sse, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })) as typeof fetch;
  try {
    let cancelled = false;
    let text = '';
    await chatWithAI(
      [{ role: 'user', parts: [{ text: 'hi' }] }],
      (t) => { text = t; },
      () => undefined,
      'coding',
      () => undefined,
      () => undefined,
      's1',
      undefined,
      undefined,
      { onCancelled: () => { cancelled = true; } },
    );
    assert.strictEqual(cancelled, true);
    assert.strictEqual(text, 'থামানো হয়েছে');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// B12-M3/L1: typed HTTP status + retry-after on the thrown error.
await checkAsync('chatWithAI 429 carries httpStatus and retryAfterSec', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(
    JSON.stringify({ error: 'rate limited', retryAfterSec: 42 }),
    { status: 429, headers: { 'Content-Type': 'application/json' } },
  )) as typeof fetch;
  try {
    await assert.rejects(
      chatWithAI(
        [{ role: 'user', parts: [{ text: 'hi' }] }],
        () => undefined,
        () => undefined,
        'coding',
        () => undefined,
        () => undefined,
        's1',
      ),
      (err: unknown) => {
        const e = err as { httpStatus?: number; retryAfterSec?: number };
        return e.httpStatus === 429 && e.retryAfterSec === 42;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// Source pins for wiring that needs a browser to exercise.
check('annotate handler requires annotation mode (B26-H1)', () => {
  const src = read('src/components/GoogleAIStudioCoderView.tsx');
  assert.ok(src.includes("data.type === 'nexus-preview-annotate' && annotationModeRef.current"));
});
check('no raw generated-HTML blob open (B12-H1/B26-H2)', () => {
  for (const rel of ['src/App.tsx', 'src/components/GoogleAIStudioCoderView.tsx']) {
    const src = read(rel);
    assert.ok(!src.includes('new Blob([currentSessionHtml]'), rel);
    assert.ok(src.includes('openPreviewInNewTab'), rel);
  }
});
check('App wires onCancelled/onStreamGap and drops dead regex (B12-M2/M3)', () => {
  const src = read('src/App.tsx');
  assert.ok(src.includes('onCancelled: callbacks.onCancelled'));
  assert.ok(src.includes('onStreamGap: callbacks.onStreamGap'));
  assert.ok(!src.includes('Server error (401|403|404'));
});
check('free-status poll is 10min + visibility-gated (B12-M5/C12-L8)', () => {
  const src = read('src/App.tsx');
  // Pass3 C12-L8: pin the real gate, not a string that never existed.
  assert.ok(src.includes('600_000 + Math.floor(Math.random() * 60_000)'));
  assert.ok(src.includes("if (document.visibilityState === 'visible') refreshFreeTierStatus();"));
  assert.ok(!src.includes('setInterval(loadFreeStatus'));
});

console.log(`\n${passed} passed`);
