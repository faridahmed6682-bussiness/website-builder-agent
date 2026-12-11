// Browser-accuracy Item 3 — login-page text-first + Gemma fallback.
//
// Run: npx tsx server/agent/__tests__/test-browser-login-vision.ts
// Exit 0 on pass, non-zero on failure.
//
// No live network: global fetch is stubbed for the LLM endpoint
// (FREE_LLM_API_URL), page fetches (fetchText) and the worker's
// /api/screenshot endpoint.
//
// Cases:
//   isVisionRefusal — the exact "for security reasons" wording and
//     other refusal phrasings; a real description (including one that
//     says a button is hard to see) is NOT a refusal.
//   isLoginPage — URL markers and visible-text markers; a plain page
//     is not a login page.
//   describeLiveView — a Gemini refusal retries once on the Gemma-only
//     chain (no Hydrogen anywhere) and returns the Gemma description;
//     a double refusal throws so callers fall back to page text.
//   describeLivePageText — describes from DOM text with a cheap text
//     model and no image in the request.
//   execBrowseVision — a login page is answered from page text with no
//     LLM call and no worker action/input call at all; a refused vision
//     answer is never returned — Gemma retries, then page text.
//   Static — no credential read/type is invoked on a detected login
//     page (the login branch never calls liveAction/liveInput), and the
//     text-description prompt forbids reading/typing/submitting any
//     password.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = 'fake-github-token';
process.env.RENDER_API_KEY = 'fake-render-key';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = 'http://worker.test';
process.env.BROWSER_WORKER_KEY = 'test-worker-key';
process.env.BROWSER_WORKER_URL2 = '';
process.env.FREE_LLM_API_URL = 'http://llm.test';
process.env.FREE_LLM_API_KEY = 'fake-llm-key';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const { isVisionRefusal, isLoginPage, describeLiveView, describeLivePageText, describeImage, visualQACheck, gemmaVisionChain, BROWSER_VISION_SEED } = await import('../vision.ts');
const { CHEAP_SEED } = await import('../llmClient.ts');
const { setCatalogIdsForTests } = await import('../modelChain.ts');
const { executeNexusTool } = await import('../nexusTools.ts');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const visionSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'vision.ts'), 'utf8');
const nexusToolsSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'nexusTools.ts'), 'utf8');

// Seed the live catalog so the vision/cheap chains resolve to their
// real (free) models instead of collapsing to the auto: floor.
setCatalogIdsForTests([...new Set([...CHEAP_SEED, ...BROWSER_VISION_SEED])]);

// ---------------------------------------------------------------------------
// Fetch stub — LLM endpoint, page fetches, worker screenshot
// ---------------------------------------------------------------------------
interface LlmCall { model: string; body: Record<string, unknown> }
let llmCalls: LlmCall[] = [];
let llmReplies: string[] = [];
let workerActionCalls = 0;
let workerInputCalls = 0;
let screenshotCalls = 0;

const LOGIN_HTML = '<html><body><h1>Sign in</h1><form><input placeholder="Email"><input type="password" placeholder="Password"><button>Continue with Google</button><button>Sign in</button></form><a>Forgot your password?</a></body></html>';
const ABOUT_HTML = '<html><body><h1>About us</h1><p>We sell tea and biscuits.</p></body></html>';

globalThis.fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith('http://llm.test/chat/completions')) {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    llmCalls.push({ model: typeof body.model === 'string' ? body.model : '', body });
    const reply = llmReplies.length > 0 ? (llmReplies.shift() as string) : 'A plain page with a heading.';
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url.startsWith('http://worker.test/api/screenshot')) {
    screenshotCalls += 1;
    return Promise.resolve(new Response(JSON.stringify({ jpegBase64: 'aGVsbG8=' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url.includes('/api/live/') && url.endsWith('/action')) {
    workerActionCalls += 1;
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url.includes('/api/live/') && url.endsWith('/input')) {
    workerInputCalls += 1;
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url === 'https://login.example/signin') {
    return Promise.resolve(new Response(LOGIN_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } }));
  }
  if (url === 'https://example.com/page') {
    return Promise.resolve(new Response(ABOUT_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } }));
  }
  return Promise.resolve(new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } }));
};

function resetLlm(): void {
  llmCalls = [];
  llmReplies = [];
  workerActionCalls = 0;
  workerInputCalls = 0;
  screenshotCalls = 0;
}

// ---------------------------------------------------------------------------
// isVisionRefusal
// ---------------------------------------------------------------------------
await check('refusal: exact "for security reasons" wording and other refusal phrasings', () => {
  assert.strictEqual(isVisionRefusal("I can't describe this image for security reasons."), true, 'the exact reported wording must be a refusal');
  assert.strictEqual(isVisionRefusal('I cannot describe this image.'), true);
  assert.strictEqual(isVisionRefusal('I am unable to help with this image.'), true);
  assert.strictEqual(isVisionRefusal("I'm sorry, I cannot provide a description of this image."), true);
  assert.strictEqual(isVisionRefusal('I refuse to describe this page.'), true);
  assert.strictEqual(isVisionRefusal('I cannot view this screenshot.'), true);
  assert.strictEqual(isVisionRefusal(''), false, 'empty text is not a refusal (it is an empty reply)');
});

await check('R2-P2-S11-L4: generic refusals count, quoted security text does not', () => {
  for (const r of [
    'Sorry, I cannot assist with this request.',
    'I am unable to process this request.',
    'As an AI, I cannot view images.',
    'I do not have access to the image.',
  ]) {
    assert.strictEqual(isVisionRefusal(r), true, r);
  }
  assert.strictEqual(isVisionRefusal('The page shows a banner: sign in for security reasons.'), false, 'quoted page text is not a refusal');
});

await check('refusal: a real description is NOT a refusal', () => {
  assert.strictEqual(isVisionRefusal('The page shows a login form with a Sign in button and a password field.'), false);
  assert.strictEqual(isVisionRefusal('I cannot see the submit button clearly — it is cut off at the edge.'), false, 'a partial description must not be misread as a refusal');
  assert.strictEqual(isVisionRefusal('Page title "Welcome". Main content: a list of three products.'), false);
});

// ---------------------------------------------------------------------------
// isLoginPage
// ---------------------------------------------------------------------------
await check('login detection: URL markers and visible-text markers', () => {
  assert.strictEqual(isLoginPage('https://example.com/login'), true);
  assert.strictEqual(isLoginPage('https://example.com/signin'), true);
  assert.strictEqual(isLoginPage('https://example.com/auth/callback'), true);
  assert.strictEqual(isLoginPage('https://example.com/account/settings'), true);
  assert.strictEqual(isLoginPage('https://example.com/page', 'Please sign in with your password to continue.'), true);
  assert.strictEqual(isLoginPage('https://example.com/page', 'Log in or Continue with Google'), true);
  assert.strictEqual(isLoginPage('https://example.com/page', 'Welcome to our shop. We sell tea and biscuits.'), false);
  assert.strictEqual(isLoginPage('https://example.com/page'), false);
  assert.strictEqual(isLoginPage(''), false);
});

await check('R2-P2-S11-L3: header sign-in link alone is not a login page', () => {
  assert.strictEqual(isLoginPage('https://example.com/', 'Home Products Sign in Cart Checkout'), false);
  assert.strictEqual(isLoginPage('https://example.com/', 'Home Log in Products'), false);
  assert.strictEqual(isLoginPage('https://example.com/page', 'Sign in Email Password'), true, 'weak marker + password corroborates');
});

// ---------------------------------------------------------------------------
// gemmaVisionChain — Gemma only, no Hydrogen, no seed change
// ---------------------------------------------------------------------------
await check('gemma chain: Gemma-only retry, no Hydrogen, seed untouched', () => {
  const chain = gemmaVisionChain();
  assert.ok(chain.includes('google/gemma-4-31b-it:free'), 'the retry chain must be Gemma');
  assert.ok(!chain.some((m) => /hydrogen/i.test(m)), 'the retry chain must never contain Hydrogen');
  assert.deepStrictEqual(BROWSER_VISION_SEED, ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'google/gemma-4-31b-it:free'], 'BROWSER_VISION_SEED must be unchanged');
});

// ---------------------------------------------------------------------------
// describeLiveView — Gemma retry on refusal
// ---------------------------------------------------------------------------
await check('describeLiveView: Gemini refusal retries on Gemma and returns the Gemma description', async () => {
  resetLlm();
  llmReplies = [
    "I can't describe this image for security reasons.",
    'The page shows a sign-in form with an Email field, a Password field, and a Sign in button.',
  ];
  const view = await describeLiveView('aGVsbG8=', 'sign in');
  assert.strictEqual(view.text, 'The page shows a sign-in form with an Email field, a Password field, and a Sign in button.');
  assert.strictEqual(llmCalls.length, 2, 'a refusal must trigger exactly one retry');
  assert.strictEqual(llmCalls[0].model, 'gemini-3.8-flash', 'the first call must still be 3.8-flash');
  assert.strictEqual(llmCalls[1].model, 'google/gemma-4-31b-it:free', 'the retry must be Gemma');
  assert.ok(!llmCalls.some((c) => /hydrogen/i.test(c.model)), 'no call may use Hydrogen');
});

await check('describeLiveView: a clean first answer needs no retry', async () => {
  resetLlm();
  llmReplies = ['The page shows a shop homepage with three products.'];
  const view = await describeLiveView('aGVsbG8=', 'browse the shop');
  assert.ok(view.text.includes('shop homepage'));
  assert.strictEqual(llmCalls.length, 1, 'a clean answer must not retry');
});

await check('describeLiveView: double refusal throws so callers fall back to page text', async () => {
  resetLlm();
  llmReplies = [
    "I can't describe this image for security reasons.",
    'I am unable to help with this image.',
  ];
  await assert.rejects(() => describeLiveView('aGVsbG8=', 'sign in'), /refused/, 'a double refusal must throw, never return the refusal as an answer');
  assert.strictEqual(llmCalls.length, 2, 'both legs must have been tried');
});

await check('R2-P2-S11-M5: describeImage refusal retries Gemma, double refusal throws', async () => {
  resetLlm();
  llmReplies = ["I can't describe this image for security reasons.", 'A shop homepage with a green header and product cards.'];
  const out = await describeImage('aGVsbG8=', 'image/jpeg', { forBuild: false });
  assert.ok(out.brief.includes('shop homepage'), 'the Gemma brief must be returned, not the refusal');
  assert.strictEqual(llmCalls.length, 2, 'a refusal must trigger exactly one retry');
  assert.strictEqual(llmCalls[1].model, 'google/gemma-4-31b-it:free', 'the retry must be Gemma');
  resetLlm();
  llmReplies = ["I can't describe this image for security reasons.", 'Sorry, I cannot assist with this request.'];
  await assert.rejects(() => describeImage('aGVsbG8=', 'image/jpeg', { forBuild: false }), /refused/, 'a double refusal must throw so the text-only fallback engages');
});

await check('R2-P2-S11-M5: visualQACheck refusal retries Gemma, double refusal throws', async () => {
  resetLlm();
  llmReplies = ['Sorry, I cannot assist with this request.', 'PASS'];
  const qa = await visualQACheck('aGVsbG8=', 'proof page');
  assert.strictEqual(qa.passed, true, 'the Gemma verdict must be used');
  assert.strictEqual(llmCalls.length, 2, 'a refusal must trigger exactly one retry');
  resetLlm();
  llmReplies = ['Sorry, I cannot assist with this request.', 'As an AI, I cannot view images.'];
  await assert.rejects(() => visualQACheck('aGVsbG8=', 'proof page'), /refused/, 'a double refusal must throw so QA skips with a reason');
});

// ---------------------------------------------------------------------------
// describeLivePageText — text-only description
// ---------------------------------------------------------------------------
await check('describeLivePageText: describes from DOM text with no image in the request', async () => {
  resetLlm();
  llmReplies = ['Sign-in page: Email field, Password field, Sign in button.'];
  const out = await describeLivePageText('Sign in\nEmail\nPassword\nSign in', 'sign in');
  assert.ok(out.text.includes('Sign-in page'));
  assert.strictEqual(llmCalls.length, 1, 'one text call');
  assert.ok(!JSON.stringify(llmCalls[0].body).includes('image'), 'the text description must send no image');
  assert.ok(!/hydrogen/i.test(llmCalls[0].model), 'the text model must not be Hydrogen');
});

await check('describeLivePageText: empty text throws', async () => {
  await assert.rejects(() => describeLivePageText('   ', 'sign in'), /No page text/, 'empty page text must throw');
});

// ---------------------------------------------------------------------------
// execBrowseVision — login text-first, refusal never returned
// ---------------------------------------------------------------------------
await check('browse_vision: a login page is answered from page text with no LLM or worker action/input call', async () => {
  resetLlm();
  const result = await executeNexusTool('browse_vision', { url: 'https://login.example/signin', question: 'What is on this page?' });
  assert.ok(!result.error, `login browse_vision must succeed, got: ${JSON.stringify(result)}`);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(message.includes('sign-in page'), `message must name the sign-in page, got: ${message}`);
  assert.ok(message.includes('Sign in'), 'message must carry the page text');
  assert.strictEqual(llmCalls.length, 0, 'no vision call may be made for a login page');
  assert.strictEqual(screenshotCalls, 0, 'no screenshot may be taken for a login page');
  assert.strictEqual(workerActionCalls, 0, 'no worker action may run for a login page');
  assert.strictEqual(workerInputCalls, 0, 'no worker input may run for a login page');
});

await check('browse_vision: a refused vision answer retries Gemma, then falls back to page text — never returned as an answer', async () => {
  resetLlm();
  llmReplies = [
    "I can't describe this image for security reasons.",
    'I am unable to help with this image.',
  ];
  const result = await executeNexusTool('browse_vision', { url: 'https://example.com/page', question: 'What is on this page?' });
  assert.ok(!result.error, `refused browse_vision must succeed via fallback, got: ${JSON.stringify(result)}`);
  const message = typeof result.message === 'string' ? result.message : '';
  assert.ok(message.includes('Vision would not describe this page'), `message must say vision refused, got: ${message}`);
  assert.ok(message.includes('About us'), 'message must carry the page-text fallback');
  assert.ok(!message.includes('for security reasons'), 'the refusal itself must never be returned as the answer');
  assert.strictEqual(llmCalls.length, 2, 'Gemini then Gemma must both have been tried');
  assert.strictEqual(llmCalls[1].model, 'google/gemma-4-31b-it:free', 'the retry must be Gemma');
});

// ---------------------------------------------------------------------------
// Static — no credential path on login pages
// ---------------------------------------------------------------------------
await check('static: no credential read/type is invoked on a detected login page', () => {
  const at = nexusToolsSrc.indexOf('if (isLoginPage(url, pageText))');
  assert.ok(at >= 0, 'the login branch must exist in execBrowseVision');
  const branch = nexusToolsSrc.slice(at, nexusToolsSrc.indexOf('// 2. Screenshot', at));
  assert.ok(!branch.includes('liveAction'), 'the login branch must not call liveAction');
  assert.ok(!branch.includes('liveInput'), 'the login branch must not call liveInput');
  assert.ok(!branch.includes('browser_type'), 'the login branch must not type');
  assert.ok(visionSrc.includes('Do NOT read, repeat, type, or submit any password'), 'the text-description prompt must forbid credential handling');
  const openAt = nexusToolsSrc.indexOf('if (isLoginPage(');
  assert.ok(openAt >= 0, 'isLoginPage must be used somewhere in the tools');
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\nFAIL: ${failures.length} of ${checks} checks failed:\n${failures.map((f) => ` - ${f}`).join('\n')}`);
  process.exit(1);
} else {
  console.log(`PASS: ${checks} checks passed (test-browser-login-vision).`);
}
