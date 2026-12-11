// R2 Pass 3 slice 11 (intent-vision) fixes — M1..M5, L1..L6.
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s11-intent-vision.ts
// Exit 0 on pass, non-zero on failure. No network, no keys: pure
// parser/classifier probes plus static checks for the two live-view
// attach sites (M5), which cannot run without a live browser session.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.NODE_ENV = 'test';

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

const { parseVisualQAVerdict, asksAboutImage, isLoginPage, isVisionRefusal } = await import('../vision.ts');
const { classifyIntentLocal, isCurrentQuestion } = await import('../intentGate.ts');
const { parseOcrVersion, parseDelegateFiles } = await import('../openCodeReview.ts');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const orchestratorSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'apiOrchestrator.ts'), 'utf8');

// --- M1: negation strip must not cross "and + new subject" ----------------
check('M1: PASS caveat with a real defect after "and <subject>" fails', () => {
  for (const v of [
    'PASS, not bad and the footer is clipped',
    'PASS, no complaints and hero broken',
    'PASS, nothing wrong and footer clipped',
    'PASS, not perfect and hero clipped',
    // Pass 2 contrast shapes stay failing.
    'PASS, no issues and footer clipped',
    'PASS, not clipped but broken',
    'PASS, no defects but hero broken',
    'PASS, not perfect but clipped',
  ]) {
    assert.equal(parseVisualQAVerdict(v).passed, false, v);
  }
});
check('M1: genuine shared-negation PASS verdicts still pass', () => {
  for (const v of [
    'PASS, no issues or problems',
    'PASS, no scrolling issues',
    'PASS, no defects or clipping',
    'PASS, nothing is broken',
    'PASS, free of defects',
    'PASS, no broken images or missing text',
    'PASS, not broken and not clipped',
  ]) {
    assert.deepEqual(parseVisualQAVerdict(v), { passed: true, findings: '' }, v);
  }
});

// --- M2: defect vocabulary covers the QA prompt's own defect list ---------
check('M2: PASS caveat naming clipping/blurry/contrast/cut-off/loading fails', () => {
  for (const v of [
    'PASS, footer clipping',
    'PASS, text is blurry',
    'PASS, low contrast text in footer',
    'PASS, footer text too small',
    'PASS, heading cut-off at edge',
    'PASS, images not loading',
    'PASS, button unclickable',
    'PASS, nav overlapping hero',
    'PASS, text overflowing',
  ]) {
    assert.equal(parseVisualQAVerdict(v).passed, false, v);
  }
});
check('M2: negated widened defect words still pass', () => {
  for (const v of [
    'PASS, no clipping',
    'PASS, not blurry',
    'PASS, no low contrast text',
    'PASS, nothing cut-off',
    'PASS, no unclickable buttons',
  ]) {
    assert.deepEqual(parseVisualQAVerdict(v), { passed: true, findings: '' }, v);
  }
});

// --- L1: n't repeat + "not yet <defect>" ----------------------------------
check('L1: isn\'t broken or clipped / not yet clipped pass', () => {
  for (const v of [
    "PASS, isn't broken or clipped",
    'PASS, not yet clipped',
    'PASS, no invisible text',
    'PASS, defect-free',
    "PASS, isn't broken",
    'PASS, never clipped',
    'PASS, not broken yet',
  ]) {
    assert.deepEqual(parseVisualQAVerdict(v), { passed: true, findings: '' }, v);
  }
  assert.equal(parseVisualQAVerdict('PASS, not yet perfect but clipped').passed, false);
});

// --- M3: asksAboutImage misses --------------------------------------------
check('M3: what does it say / transcribe-class / এতে ask about the image', () => {
  for (const q of [
    'what does it say?',
    'transcribe this',
    'summarize this',
    'summarise this',
    'analyse this',
    'analyze this',
    'check this',
    'এতে কী আছে?',
    'কী আছে এতে?',
    // Pass 2 shapes stay true.
    'read this',
    'translate this',
    'এটা পড়ো',
    'ওটা কী?',
    'এটি কী?',
    'সেটা কী?',
    'এখানে কী লেখা?',
    'কী লেখা আছে?',
    'what color?',
    'explain',
    'describe it',
    "what's in this image?",
    'is this design good?',
  ]) {
    assert.equal(asksAboutImage(q), true, q);
  }
});

// --- L2: asksAboutImage over-triggers --------------------------------------
check('L2: non-image asks do not trigger vision', () => {
  for (const q of [
    'I see it now, thanks',
    'explain it to me',
    'read it and tell me',
    'what is a design pattern?',
    'what colour is the sky?',
    'what is written in the constitution?',
    'আমার খাতায় লেখা আছে',
    'what is that noise?',
    // Pass 2 shapes stay false.
    'what time is it?',
    'how is it going?',
    'tell me a joke, this is boring',
    'hi',
    'nice pic!',
    'build a site like this design',
  ]) {
    assert.equal(asksAboutImage(q), false, q);
  }
});

// --- M4: dotted-name pairs / dir-word slash lists --------------------------
check('M4: Node.js/React and dir-word slash lists are not agent-loop tasks', () => {
  for (const q of [
    'what is Node.js/React?',
    'Vue.js/Nuxt difference?',
    'what does home/about/contact mean in a menu?',
    'what is TCP/IP/UDP?',
    'what does yes/no/maybe mean?',
  ]) {
    assert.notEqual(classifyIntentLocal(q), 'task', q);
  }
  assert.equal(classifyIntentLocal('what is Node.js/React?'), 'casual');
  assert.equal(classifyIntentLocal('build/dist/assets explained'), 'casual');
  assert.notEqual(classifyIntentLocal('pages/home/about'), 'task');
});
check('M4: real paths and domains still route to the agent loop', () => {
  for (const q of ['src/components/Button', '/usr/local/bin', 'example.com/page', 'src/index.ts', 'server/agent/vision']) {
    assert.equal(classifyIntentLocal(q), 'task', q);
  }
});

// --- M5: known login page never falls through to a screenshot -------------
check('M5: both live-view attach sites gate frame vision on not-login', () => {
  assert.ok(
    orchestratorSrc.includes('if (!attached && !isLoginUrl)'),
    'post-action attach must gate frame vision on !isLoginUrl',
  );
  assert.ok(
    orchestratorSrc.includes('if (!attached && !isLoginOpen)'),
    'browser-open attach must gate frame vision on !isLoginOpen',
  );
  // The known-login failure path attaches an honest text note instead.
  assert.ok(orchestratorSrc.includes('no screenshot sent'), 'login failure note must say no screenshot was sent');
});

// --- L3: isLoginPage proximity / field-label signals -----------------------
check('L3: homepages with footer auth links are not login pages', () => {
  for (const t of [
    'Home Sign in Cart Forgot your password? Help',
    'Sign in Create your account Cart',
    'Log in Subscribe Password managers article',
    'Welcome to our store. Create an account with us today for member prices. Shop now.',
    'Home Products Sign in Cart Checkout',
    'Home Log in Products',
  ]) {
    assert.equal(isLoginPage('https://example.com/', t), false, t);
  }
});
check('L3: real login / signup / challenge text still detected', () => {
  for (const t of [
    'Sign in Email Password',
    'Please sign in with your password to continue.',
    'Log in or Continue with Google',
    'Create your account to continue.',
    'Two-step verification is required.',
    'Enter the verification code we sent you.',
    'Sign in Email Password Forgot your password?',
    'Create account Email Password Sign up',
  ]) {
    assert.equal(isLoginPage('https://example.com/page', t), true, t);
  }
  assert.equal(isLoginPage('https://example.com/login'), true);
});

// --- L4: isVisionRefusal generic shapes / quoted text ----------------------
check('L4: generic refusals count, quoted provide/details does not', () => {
  for (const r of [
    "I can't help with that.",
    'This image cannot be described.',
    'As an AI language model, I do not have the ability to view images.',
    'Sorry, I cannot assist with this request.',
    'I am unable to process this request.',
    'As an AI, I cannot view images.',
    'I do not have access to the image.',
    "I'm sorry, I cannot provide a description of this image.",
  ]) {
    assert.equal(isVisionRefusal(r), true, r);
  }
  assert.equal(
    isVisionRefusal('The screenshot shows a button labelled "I cannot provide details".'),
    false,
    'quoted page text is not a refusal',
  );
  assert.equal(isVisionRefusal('The page shows a banner: sign in for security reasons.'), false);
  assert.equal(isVisionRefusal('The page shows a login form with a Sign in button and a password field.'), false);
});

// --- L5: definition carve-out must not suppress a compound current part ---
check('L5: compound definition + current question is current', () => {
  assert.equal(isCurrentQuestion('what does today mean and what is the gold price today?'), true);
  assert.equal(isCurrentQuestion('আজকের খবর বলো, দাম মানে কি'), true);
  assert.equal(classifyIntentLocal('what does today mean and what is the gold price today?'), 'task');
});
check('L5: pure definitions of time words stay not-current / casual', () => {
  for (const q of ['what does today mean?', 'explain what latest means', 'আজ মানে কি', 'define current', 'meaning of today']) {
    assert.equal(isCurrentQuestion(q), false, q);
    assert.equal(classifyIntentLocal(q), 'casual', q);
  }
  for (const q of ['what is the latest update', 'আজকের আপডেট কি', 'what is the gold price today?']) {
    assert.equal(isCurrentQuestion(q), true, q);
  }
});

// --- L6: OCR version label + delegate path filter --------------------------
check('L6: same-line runtime version does not satisfy the OCR floor', () => {
  assert.equal(parseOcrVersion('ocr (built with go 1.22.0) version 1.9.0'), null);
  assert.equal(parseOcrVersion('ocr version 1.12.0'), '1.12.0');
  assert.equal(parseOcrVersion('go version 9.9.9\nocr version 1.10.0'), '1.10.0');
  assert.equal(parseOcrVersion('1.12.0'), '1.12.0');
  assert.equal(parseOcrVersion('ocr version unknown'), null);
});
check('L6: absolute / parent-escaping delegate entries are filtered', () => {
  assert.deepEqual(
    parseDelegateFiles('["../etc/passwd", "/etc/passwd", "src/../../etc/passwd", "src/a.ts", "--help", "-rf"]'),
    ['src/a.ts'],
  );
  assert.deepEqual(parseDelegateFiles('src/a.ts\n../secret.txt\n/etc/passwd\nsrc/b.ts'), ['src/a.ts', 'src/b.ts']);
});

if (failures.length > 0) {
  console.error(`\nFAIL: ${failures.length} of ${checks} checks failed:\n${failures.map((f) => ` - ${f}`).join('\n')}`);
  process.exit(1);
} else {
  console.log(`PASS: ${checks} checks passed (test-r2p3-s11-intent-vision).`);
}
