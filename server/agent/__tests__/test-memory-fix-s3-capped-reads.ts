// Memory-fix round S3 — capped response-body reads (research R3–R7).
//
// Run: npx tsx server/agent/__tests__/test-memory-fix-s3-capped-reads.ts
// Repo style: standalone, node:assert, no network (global fetch stubbed
// where a module needs it). Run from the repo root.
//
// Proves the shared capped-body helper truncates a huge body WITHOUT
// buffering it whole: the mock stream counts every chunk pulled, and
// the helper must stop pulling long before the stream is exhausted.
// Also proves workerFetchBinary's default cap bites on the legacy
// arrayBuffer branch and on a streaming body when no caller passes a cap.

import assert from 'node:assert';

process.env.SERVER_AUTH_TOKEN = 'test-token-for-memory-fix-s3-only';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = 'http://worker.test';
process.env.BROWSER_WORKER_KEY = 'test-worker-key';
process.env.BROWSER_WORKER_URL2 = '';
process.env.FREE_LLM_API_URL = 'http://llm.test';
process.env.FREE_LLM_API_KEY = 'test-free-llm-key';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const { readCappedBodyText, readCappedBodyTextOrThrow } = await import('../cappedBody.ts');
const { workerFetchBinaryWithFallback, DEFAULT_WORKER_BINARY_MAX_BYTES } = await import('../browserWorker.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL ${name}`);
  }
}

const CHUNK = 64 * 1024; // 64 KiB per pull
const MB = 1024 * 1024;

/** A Response whose body is a counted stream: `totalChunks` chunks of
 * `CHUNK` bytes are available, but the reader may stop early. */
function countedResponse(totalChunks: number): { res: Response; pulls: () => number } {
  let pulls = 0;
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (sent >= totalChunks) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(new Uint8Array(CHUNK).fill(0x61)); // 'a'
    },
  });
  return { res: new Response(stream), pulls: () => pulls };
}

await check('capped read: small body returns whole text, not truncated', async () => {
  const { res } = countedResponse(2); // 128 KiB available
  const out = await readCappedBodyText(res, MB);
  assert.strictEqual(out.truncated, false);
  assert.strictEqual(out.text.length, 2 * CHUNK);
  assert.ok(/^a+$/.test(out.text));
});

await check('capped read: huge body truncated at the cap WITHOUT being buffered whole', async () => {
  const totalChunks = 1024; // 64 MiB available
  const { res, pulls } = countedResponse(totalChunks);
  const out = await readCappedBodyText(res, MB);
  assert.strictEqual(out.truncated, true);
  // At most the cap, in bytes ('a' is 1 byte in UTF-8).
  assert.ok(Buffer.byteLength(out.text, 'utf-8') <= MB, `text must fit the 1 MB cap, got ${out.text.length}`);
  assert.ok(out.text.length > 0, 'the head of the body must still be returned');
  // The reader must have stopped early: 16 chunks reach 1 MiB, the
  // 17th crosses the cap — far fewer than the 1024 available. (+1
  // slack: the stream may prefetch one chunk past the crossing read.)
  assert.ok(pulls() <= 18, `reader must stop at the cap, pulled ${pulls()} of ${totalChunks} chunks`);
  assert.ok(pulls() < totalChunks, 'the stream must not be exhausted');
});

await check('capped read: body exactly at the cap is not truncated', async () => {
  const { res } = countedResponse(16); // exactly 1 MiB
  const out = await readCappedBodyText(res, MB);
  assert.strictEqual(out.truncated, false);
  assert.strictEqual(out.text.length, MB);
});

await check('capped read (throwing): under cap returns text, over cap throws', async () => {
  const small = new Response('{"ok":true}');
  assert.strictEqual(await readCappedBodyTextOrThrow(small, MB, 'Test body'), '{"ok":true}');
  const { res } = countedResponse(64); // 4 MiB available
  await assert.rejects(
    readCappedBodyTextOrThrow(res, MB, 'Test body'),
    /Test body exceeds the 1 MB size cap/,
  );
});

await check('capped read: no-body fallback slices instead of buffering whole', async () => {
  const big = 'x'.repeat(3 * MB);
  const fake = { body: null, text: async () => big } as unknown as Response;
  const out = await readCappedBodyText(fake, MB);
  assert.strictEqual(out.truncated, true);
  assert.ok(Buffer.byteLength(out.text, 'utf-8') <= MB);
});

await check('workerFetchBinary: default cap is 50 MB', () => {
  assert.strictEqual(DEFAULT_WORKER_BINARY_MAX_BYTES, 50 * 1024 * 1024);
});

await check('workerFetchBinary: default cap bites on the arrayBuffer branch (no cap passed)', async () => {
  const cfg = { primaryUrl: 'http://worker.test', secondaryUrl: '', apiKey: 'test-worker-key' };
  const big = Buffer.alloc(60 * 1024 * 1024, 0x62);
  globalThis.fetch = (async () => ({ ok: true, body: null, arrayBuffer: async () => big }) as unknown as Response) as typeof fetch;
  await assert.rejects(
    workerFetchBinaryWithFallback(cfg, '/api/live/s1/file', 15000),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /exceeds the 50 MB cap/);
      assert.strictEqual((err as { status?: number }).status, 413);
      return true;
    },
  );
});

await check('workerFetchBinary: default cap bites while streaming (no cap passed)', async () => {
  const cfg = { primaryUrl: 'http://worker.test', secondaryUrl: '', apiKey: 'test-worker-key' };
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(CHUNK).fill(0x63));
    },
  });
  globalThis.fetch = (async () => ({ ok: true, body: stream }) as unknown as Response) as typeof fetch;
  await assert.rejects(
    workerFetchBinaryWithFallback(cfg, '/api/live/s1/file', 15000),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /exceeds the 50 MB cap/);
      return true;
    },
  );
  // 50 MiB / 64 KiB = 800 chunks to reach the cap; the 801st crosses it
  // (+1 slack for a prefetched chunk). The stream is unbounded (pull
  // never closes), so any early stop proves the cap bit while streaming
  // instead of buffering forever.
  assert.ok(pulls <= 802, `reader must stop at the cap, pulled ${pulls} chunks`);
});

await check('workerFetchBinary: small body still returns whole bytes with no cap passed', async () => {
  const cfg = { primaryUrl: 'http://worker.test', secondaryUrl: '', apiKey: 'test-worker-key' };
  const small = new Uint8Array([1, 2, 3, 4]);
  globalThis.fetch = (async () => new Response(small)) as typeof fetch;
  const { bytes } = await workerFetchBinaryWithFallback(cfg, '/api/live/s1/frame', 15000);
  assert.deepStrictEqual(Array.from(bytes), [1, 2, 3, 4]);
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\nFAIL: ${failures.length} of ${checks} checks failed:\n${failures.map((f) => ` - ${f}`).join('\n')}`);
  process.exit(1);
} else {
  console.log(`PASS: ${checks} checks passed (test-memory-fix-s3-capped-reads).`);
}
