// Round-5 security audit fix (2026-12-03) — M1 + L1.
//
// R4 M1 scrubbed key material in the *stored* lastError (key-state file,
// in-memory copies, system log), but the *thrown / returned* error was
// never scrubbed: the same raw provider text travelled a second route
// straight to the client — the agent-loop failure bubble (the thrown
// streamOpenAICompatible error, stored raw in lastFailureMessage and sent
// to the pairing's browser as an SSE `error` event) and the embedded
// router's /v1 mount (the thrown router error, returned verbatim as the
// /v1 error JSON). R5 L1: KEY_MATERIAL_RE missed the GitHub OAuth /
// user-to-server / server-to-server / refresh token prefixes.
//
// Fix: scrubKeyMaterial at the throw/return boundaries —
//   - apiOrchestrator.streamOpenAICompatible: non-OK throw + mid-stream
//     SSE error-chunk throw (classification above reads the RAW msg /
//     streamError.message, so scrubbing only the thrown copy cannot break
//     the 429/quota/503 classifiers)
//   - apiOrchestrator agent loop: finalUserError built from
//     lastFailureMessage (defence in depth — classification already ran)
//   - apiOrchestrator image-describe failure action
//   - router/index.ts routeChatCompletion: lastErr built from the raw
//     upstream body + the /v1 mount catch (status classification reads
//     the raw msg first)
//   - llmClient.ts external-path throw (raw upstream body)
//   - server.ts global /api error handler + the /api/gemini/chat catch
//     (both scrub only the client-facing copy; server.ts errMsg itself
//     stays raw because callers also use it for server-side
//     classification, e.g. the /Viewport must be/ check)
//   - keyScrub.ts: gho_ / ghu_ / ghs_ / ghr_ arms added to KEY_MATERIAL_RE
//
// Every check below is a NEGATIVE CONTROL: each assertion FAILS on the
// pre-fix behaviour and passes only with the fix.
//
// Run: npx tsx server/agent/__tests__/test-r5-security-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: all state lives in a temp cwd's data/ dir
// (chdir BEFORE importing — the agent modules resolve data paths at
// load), keys are fake values, fetch is stubbed (any provider fetch is a
// failure); the /v1 mount check runs a real Express app on 127.0.0.1
// with an ephemeral port, reached through the unstubbed real fetch.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const FAKE_GEMINI_R5 = `AIza${'R'.repeat(35)}`;
const FAKE_GROQ_R5 = `gsk_${'S'.repeat(52)}`;
const FAKE_SK_R5 = `sk-${'T'.repeat(32)}`;
const FAKE_GHO_R5 = `gho_${'U'.repeat(36)}`;
const FAKE_GHU_R5 = `ghu_${'V'.repeat(36)}`;
const FAKE_GHS_R5 = `ghs_${'W'.repeat(36)}`;
const FAKE_GHR_R5 = `ghr_${'X'.repeat(36)}`;
const FAKE_GHP_R5 = `ghp_${'Y'.repeat(36)}`;
const FAKE_PAT_R5 = `github_pat_${'Z'.repeat(22)}_${'A'.repeat(59)}`;
const ROUTER_KEY_R5 = 'r5-test-router-key-0123456789abcdef';

process.env.SERVER_AUTH_TOKEN = 'r5-test-server-token-0123456789abcdef';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = FAKE_GEMINI_R5;
process.env.GEMINI_API_KEYS = FAKE_GEMINI_R5;
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.ROUTER_API_KEY = ROUTER_KEY_R5;
process.env.FREE_LLM_API_URL = '';
process.env.FREE_LLM_API_KEY = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r5-secfix-'));
process.chdir(TMP_DIR);
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });

const { scrubKeyMaterial, KEY_MATERIAL_RE } = await import('../keyScrub.ts');
const { streamOpenAICompatible } = await import('../apiOrchestrator.ts');
const { routeChatCompletion, mountRouter } = await import('../../router/index.ts');
const { chatOnce } = await import('../llmClient.ts');
const express = (await import('express')).default;
// C03-C1: mount is identity-scoped; env keys belong to the owner pairing.
const { registerPairing } = await import('../pairingRegistry.ts');
registerPairing('r5-security-owner');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- Fetch stub: no network in this test, except localhost (the /v1 mount
// check serves a real Express app on 127.0.0.1 and reaches it with the
// real fetch). `fetchMode` selects which failure the provider answers.
// -------------------------------------------------------------------------
const realFetch = globalThis.fetch;
type FetchMode = 'router-500' | 'router-500-quota' | 'llm-422' | 'stream-500' | 'stream-sse';
let fetchMode: FetchMode = 'router-500';
globalThis.fetch = (input: unknown, init?: unknown): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith('http://127.0.0.1')) {
    return (realFetch as (a: unknown, b?: unknown) => Promise<Response>)(input, init);
  }
  switch (fetchMode) {
    case 'router-500':
      return Promise.resolve(new Response(`Gemini 500 internal error — bad key ${FAKE_GEMINI_R5}`, { status: 500 }));
    case 'router-500-quota':
      return Promise.resolve(new Response(`quota exceeded for key ${FAKE_GEMINI_R5}`, { status: 500 }));
    case 'llm-422':
      return Promise.resolve(new Response(`Unprocessable request — bad key ${FAKE_SK_R5}`, { status: 422 }));
    case 'stream-500':
      return Promise.resolve(new Response(
        JSON.stringify({ error: { message: `Gemini 500 internal error — bad key ${FAKE_GROQ_R5}`, code: 500 } }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      ));
    case 'stream-sse': {
      const sse = `data: ${JSON.stringify({ error: { message: `Provider mid-stream error — bad key ${FAKE_GROQ_R5}`, code: 500 } })}\n\n`;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse));
          controller.close();
        },
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    }
    default:
      return Promise.reject(new Error(`Unexpected fetch in test: ${url}`));
  }
};

function expectScrubbed(name: string, text: string, fakeKey: string): void {
  assert.strictEqual(text.includes(fakeKey), false, `${name} must not hold the echoed key`);
  assert.ok(text.includes('[key-redacted]'), `${name} must carry the placeholder, got ${text}`);
}

try {
  // -------------------------------------------------------------------------
  // M1 (a): agent-loop failure bubble — streamOpenAICompatible throws
  // -------------------------------------------------------------------------
  await check('M1: streamOpenAICompatible non-OK throw scrubs the echoed key, diagnostic words survive', async () => {
    fetchMode = 'stream-500';
    let thrown: unknown;
    try {
      await streamOpenAICompatible(
        'https://fake-provider.example/v1/chat/completions',
        FAKE_GROQ_R5,
        'gemini-3.5-flash-lite',
        {},
        [{ role: 'user', content: 'hi' }],
        'chat',
        () => {},
        {},
        {},
        undefined,
        '',
        undefined,
        false,
      );
    } catch (err: unknown) {
      thrown = err;
    }
    assert.ok(thrown instanceof Error, 'the 500 must throw');
    expectScrubbed('thrown error', thrown.message, FAKE_GROQ_R5);
    assert.ok(thrown.message.includes('internal error'), `diagnostic words must survive the scrub, got ${thrown.message}`);
  });

  await check('M1: streamOpenAICompatible mid-stream SSE error chunk throw scrubs the echoed key', async () => {
    fetchMode = 'stream-sse';
    let thrown: unknown;
    try {
      await streamOpenAICompatible(
        'https://fake-provider.example/v1/chat/completions',
        FAKE_GROQ_R5,
        'gemini-3.5-flash-lite',
        {},
        [{ role: 'user', content: 'hi' }],
        'chat',
        () => {},
        {},
        {},
        undefined,
        '',
        undefined,
        false,
      );
    } catch (err: unknown) {
      thrown = err;
    }
    assert.ok(thrown instanceof Error, 'the SSE error chunk must throw');
    expectScrubbed('thrown error', thrown.message, FAKE_GROQ_R5);
  });

  // -------------------------------------------------------------------------
  // M1 (b): embedded router — thrown error + /v1 mount response
  // -------------------------------------------------------------------------
  await check('M1: routeChatCompletion 500 echoing a key throws scrubbed (audit probe, fixed)', async () => {
    fetchMode = 'router-500';
    let thrown: unknown;
    try {
      await routeChatCompletion({
        model: 'gemini-3.5-flash-lite',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
        ownerKey: 'legacy',
        unfiltered: true,
      });
    } catch (err: unknown) {
      thrown = err;
    }
    assert.ok(thrown instanceof Error, 'the 500 must throw');
    expectScrubbed('thrown error', thrown.message, FAKE_GEMINI_R5);
  });

  await check('M1: /v1/chat/completions mount returns the scrubbed message, never the echoed key', async () => {
    fetchMode = 'router-500';
    const app = express();
    app.use(express.json());
    mountRouter(app);
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve) => server.on('listening', resolve));
      const port = (server.address() as { port: number }).port;
      const res = await realFetch(`http://127.0.0.1:${String(port)}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ROUTER_KEY_R5}` },
        body: JSON.stringify({ model: 'gemini-3.5-flash-lite', messages: [{ role: 'user', content: 'hi' }], ownerKey: 'r5-security-owner' }), // C03-C1 identity-scoped mount
      });
      assert.strictEqual(res.status, 502, 'the mount must answer 502 for the upstream 500');
      const body: unknown = await res.json();
      assert.ok(body !== null && typeof body === 'object', 'the mount must answer JSON');
      const msg = (body as { error?: { message?: unknown } }).error?.message;
      assert.strictEqual(typeof msg, 'string', 'the mount must carry an error message');
      expectScrubbed('returned message', msg as string, FAKE_GEMINI_R5);
    } finally {
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    }
  });

  await check('M1: classifier words survive the router scrub — a quota echo still reads as quota', async () => {
    fetchMode = 'router-500-quota';
    let thrown: unknown;
    try {
      await routeChatCompletion({
        model: 'gemini-3.5-flash-lite',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
        ownerKey: 'legacy',
        unfiltered: true,
      });
    } catch (err: unknown) {
      thrown = err;
    }
    assert.ok(thrown instanceof Error, 'the 500 must throw');
    expectScrubbed('thrown error', thrown.message, FAKE_GEMINI_R5);
    assert.ok(/quota/i.test(thrown.message), `the classifier word "quota" must survive the scrub, got ${thrown.message}`);
  });

  // -------------------------------------------------------------------------
  // M1 (c): llmClient external-path throw
  // -------------------------------------------------------------------------
  await check('M1: llmClient external-path throw (422 echoing a key) scrubs the key', async () => {
    process.env.FREE_LLM_API_URL = 'https://fake-llm.example/v1';
    process.env.FREE_LLM_API_KEY = 'r5-fake-freellm-key';
    fetchMode = 'llm-422';
    try {
      let thrown: unknown;
      try {
        await chatOnce({ internal: true, user: 'hi', chain: ['fake-model-r5'], timeoutMs: 5000 });
      } catch (err: unknown) {
        thrown = err;
      }
      assert.ok(thrown instanceof Error, 'the 422 must throw');
      expectScrubbed('thrown error', thrown.message, FAKE_SK_R5);
    } finally {
      process.env.FREE_LLM_API_URL = '';
      process.env.FREE_LLM_API_KEY = '';
    }
  });

  // -------------------------------------------------------------------------
  // L1: GitHub OAuth / user-to-server / server-to-server / refresh tokens
  // -------------------------------------------------------------------------
  for (const [label, fake] of [
    ['gho_', FAKE_GHO_R5],
    ['ghu_', FAKE_GHU_R5],
    ['ghs_', FAKE_GHS_R5],
    ['ghr_', FAKE_GHR_R5],
  ] as const) {
    await check(`L1: scrubKeyMaterial redacts a ${label} token`, () => {
      const out = scrubKeyMaterial(`token ${fake} end`);
      assert.strictEqual(out.includes(fake), false, `the ${label} token must not survive the scrub`);
      assert.ok(out.includes('[key-redacted]'), `the ${label} token must be replaced by the placeholder, got ${out}`);
    });
  }

  await check('L1: the regex still covers the pre-existing arms (AIza / gsk_ / ghp_ / github_pat_)', () => {
    for (const fake of [FAKE_GEMINI_R5, FAKE_GROQ_R5, FAKE_GHP_R5, FAKE_PAT_R5]) {
      const out = scrubKeyMaterial(`bad key ${fake}`);
      assert.strictEqual(out.includes(fake), false, `${fake.slice(0, 10)}… must still be redacted`);
      assert.ok(out.includes('[key-redacted]'), `placeholder missing for ${fake.slice(0, 10)}…`);
    }
    assert.ok(KEY_MATERIAL_RE.source.includes('gho_'), 'the shared regex must cover gho_');
    assert.ok(KEY_MATERIAL_RE.source.includes('ghu_'), 'the shared regex must cover ghu_');
    assert.ok(KEY_MATERIAL_RE.source.includes('ghs_'), 'the shared regex must cover ghs_');
    assert.ok(KEY_MATERIAL_RE.source.includes('ghr_'), 'the shared regex must cover ghr_');
  });
} finally {
  globalThis.fetch = realFetch;
}

if (failures.length > 0) {
  console.error(`r5-security-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r5-security-fixes: all ${String(checks)} checks passed`);
