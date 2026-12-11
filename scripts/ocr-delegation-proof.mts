// OCR delegation proof — stub `ocr` binaries only, no real binary, no real
// API keys, no network.
// Run: npx tsx scripts/ocr-delegation-proof.mts
// Proves (coding-power upgrade, report Part 1 #1 Alibaba Open Code Review,
// DELEGATION mode only):
//  1. Absent CLI: runOcrDelegation returns available:false + a reason, never
//     throws; the review-brief section is empty (brief unchanged).
//  2. Old CLI (< 1.11.1): refused with a version reason (September 2026
//     advisory fix floor).
//  3. Unparseable version: refused (the advisory fix cannot be confirmed).
//  4. Good stub CLI (>= 1.11.1): delegation returns the selected files +
//     resolved rules; the brief section names them.
//  5. Failing `delegate preview` (e.g. not a git checkout): a skip, never
//     a throw.
//  6. Source hygiene: no vendor token-ratio claim, no other open-code-review
//     project, no model key, and no native-mode (`ocr review` / `ocr scan`)
//     invocation anywhere in the integration. The registry skill entry
//     says delegation is NOT AVAILABLE (R1 H4 resolution — the module
//     still exists and still enforces its 1.11.1 floor, asserted above,
//     but the skill must not teach the floor as if it were usable).
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// --- Isolation (R2-P3-S29 pattern, same as visual-qa-proof) ----------------
// Server modules pin data/ (keyState, modelChain, usage, chats, ...),
// projects/ and .secrets.json from process.cwd() at import time. Running
// from the repo root made this proof read AND write the checkout's
// accumulated runtime state: prior suite runs share fake keys, so
// data/key-state.json can accumulate counters at a provider's daily
// budget and gate this proof's keys out (the visual-qa / reviewer-gate
// poisoning). Chdir to a fresh tmp dir BEFORE importing any server
// module (and before computing any cwd-relative backup path) so every
// state file starts empty and lands in tmp, never in the repo.
// data/ and projects/ are deliberately NOT linked in — they are the
// state being isolated from.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-delegation-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- Fake keys (obviously not real) / no keys at all ------------------------
delete process.env.GEMINI_API_KEY;
delete process.env.GEMINI_API_KEYS;
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.OCR_CLI_PATH;

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-delegation-proof-'));
const repoRoot = new URL('..', import.meta.url).pathname;

const { runOcrDelegation, resolveOcrBinary, ocrReviewBriefSection, OCR_MIN_VERSION } = await import('../server/agent/openCodeReview.ts');

assert.strictEqual(OCR_MIN_VERSION, '1.11.1', `version floor must be 1.11.1, got ${OCR_MIN_VERSION}`);

/** Write a stub `ocr` executable that answers per `script` lines. */
async function writeStubOcr(dir: string, script: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const binPath = path.join(dir, 'ocr');
  await fs.writeFile(binPath, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return binPath;
}

const GOOD_SCRIPT = `if [ "$1" = "--version" ]; then echo "ocr version 1.12.0"; exit 0; fi
if [ "$1" = "delegate" ] && [ "$2" = "preview" ]; then echo '["src/a.ts", "src/b.ts"]'; exit 0; fi
if [ "$1" = "delegate" ] && [ "$2" = "rule" ]; then echo "RULES: check null handling in src/a.ts; check XSS escaping in src/b.ts"; exit 0; fi
echo "unknown command: $*" >&2; exit 2`;

const OLD_SCRIPT = `if [ "$1" = "--version" ]; then echo "ocr version 1.10.9"; exit 0; fi
echo "unknown command: $*" >&2; exit 2`;

const UNPARSEABLE_SCRIPT = `if [ "$1" = "--version" ]; then echo "ocr version unknown"; exit 0; fi
echo "unknown command: $*" >&2; exit 2`;

const FAILING_PREVIEW_SCRIPT = `if [ "$1" = "--version" ]; then echo "ocr version 1.12.0"; exit 0; fi
if [ "$1" = "delegate" ] && [ "$2" = "preview" ]; then echo "fatal: not a git repository" >&2; exit 128; fi
echo "unknown command: $*" >&2; exit 2`;

// --- 1. Absent CLI ------------------------------------------------------------
{
  const savedPath = process.env.PATH ?? '';
  process.env.PATH = '/usr/bin:/bin';
  delete process.env.OCR_CLI_PATH;
  const res = await runOcrDelegation({ cwd: tmpDir });
  assert.strictEqual(res.available, false, 'absent ocr must be unavailable');
  assert.ok(res.skippedReason?.includes('not installed'), `absent reason must say the CLI is not installed, got: ${res.skippedReason ?? ''}`);
  assert.strictEqual(ocrReviewBriefSection(res), '', 'absent ocr must add nothing to the review brief');
  process.env.PATH = savedPath;
  console.log('absent CLI: skipped with reason, brief unchanged, no throw');
}

// --- 2. Old CLI (< 1.11.1) ----------------------------------------------------
{
  const bin = await writeStubOcr(path.join(tmpDir, 'bin-old'), OLD_SCRIPT);
  process.env.OCR_CLI_PATH = bin;
  const resolved = await resolveOcrBinary();
  assert.strictEqual(resolved.available, false, 'ocr 1.10.9 must be refused');
  assert.strictEqual(resolved.version, '1.10.9', `version must parse as 1.10.9, got ${resolved.version ?? ''}`);
  assert.ok(resolved.skippedReason?.includes('1.11.1'), `old-version reason must name the 1.11.1 floor, got: ${resolved.skippedReason ?? ''}`);
  const res = await runOcrDelegation({ cwd: tmpDir });
  assert.strictEqual(res.available, false, 'delegation with ocr 1.10.9 must be unavailable');
  console.log('old CLI (1.10.9): refused, 1.11.1 floor named');
}

// --- 3. Unparseable version ----------------------------------------------------
{
  const bin = await writeStubOcr(path.join(tmpDir, 'bin-unparseable'), UNPARSEABLE_SCRIPT);
  process.env.OCR_CLI_PATH = bin;
  const resolved = await resolveOcrBinary();
  assert.strictEqual(resolved.available, false, 'an unparseable ocr version must be refused');
  assert.ok(resolved.skippedReason?.includes('Could not determine'), `reason must say the version could not be determined, got: ${resolved.skippedReason ?? ''}`);
  console.log('unparseable version: refused');
}

// --- 4. Good stub CLI ----------------------------------------------------------
{
  const bin = await writeStubOcr(path.join(tmpDir, 'bin-good'), GOOD_SCRIPT);
  process.env.OCR_CLI_PATH = bin;
  const resolved = await resolveOcrBinary();
  assert.strictEqual(resolved.available, true, `good stub must resolve, got: ${resolved.skippedReason ?? ''}`);
  assert.strictEqual(resolved.version, '1.12.0', `version must parse as 1.12.0, got ${resolved.version ?? ''}`);
  const res = await runOcrDelegation({ cwd: tmpDir });
  assert.strictEqual(res.available, true, 'delegation with a good stub must be available');
  assert.deepStrictEqual(res.files, ['src/a.ts', 'src/b.ts'], `delegate preview must return the selected files, got: ${res.files.join(',')}`);
  assert.ok(res.rulesText.includes('null handling'), `delegate rule text must come through, got: ${res.rulesText}`);
  const section = ocrReviewBriefSection(res);
  assert.ok(section.includes('src/a.ts') && section.includes('src/b.ts'), 'brief section must name the selected files');
  assert.ok(section.includes('null handling'), 'brief section must carry the resolved rules');
  assert.ok(section.includes('second reviewer'), 'brief section must say OCR is a second reviewer, not a replacement');
  console.log(`good CLI (1.12.0): files [${res.files.join(', ')}], rules captured, brief section built`);
}

// --- 5. Failing delegate preview ------------------------------------------------
{
  const bin = await writeStubOcr(path.join(tmpDir, 'bin-failing'), FAILING_PREVIEW_SCRIPT);
  process.env.OCR_CLI_PATH = bin;
  const res = await runOcrDelegation({ cwd: tmpDir });
  assert.strictEqual(res.available, false, 'a failing delegate preview must be a skip, not a throw');
  assert.ok(res.skippedReason?.includes('delegate preview'), `reason must name delegate preview, got: ${res.skippedReason ?? ''}`);
  assert.strictEqual(ocrReviewBriefSection(res), '', 'a failed delegation must add nothing to the review brief');
  console.log('failing delegate preview: skipped with reason, brief unchanged, no throw');
}

// --- 5b. R2-P2-S11-L6: wrong-component version + flag-shaped JSON files -----
{
  const script = `if [ "$1" = "--version" ]; then printf 'go version 9.9.9\nocr version 1.10.0\n'; exit 0; fi
echo "unknown command: $*" >&2; exit 2`;
  const bin = await writeStubOcr(path.join(tmpDir, 'bin-wrong-version'), script);
  process.env.OCR_CLI_PATH = bin;
  const resolved = await resolveOcrBinary();
  assert.strictEqual(resolved.version, '1.10.0', `the ocr-labelled version must win over an earlier component version, got ${resolved.version ?? ''}`);
  assert.strictEqual(resolved.available, false, 'ocr 1.10.0 must be refused even when another component prints 9.9.9 first');
  console.log('wrong-component version first: ocr label wins, floor enforced');
}
{
  const script = `if [ "$1" = "--version" ]; then echo "ocr version 1.12.0"; exit 0; fi
if [ "$1" = "delegate" ] && [ "$2" = "preview" ]; then echo '["--help", "-rf", "a b.ts", "1.11.1", "src/a.ts"]'; exit 0; fi
if [ "$1" = "delegate" ] && [ "$2" = "rule" ]; then echo "RULES for $3"; exit 0; fi
echo "unknown command: $*" >&2; exit 2`;
  const bin = await writeStubOcr(path.join(tmpDir, 'bin-flag-files'), script);
  process.env.OCR_CLI_PATH = bin;
  const res = await runOcrDelegation({ cwd: tmpDir });
  assert.deepStrictEqual(res.files, ['src/a.ts'], `flag-shaped / whitespace / version-like JSON entries must be filtered, got: ${res.files.join(',')}`);
  console.log('flag-shaped JSON file entries: filtered before delegate rule');
}

delete process.env.OCR_CLI_PATH;

// --- 6. Source hygiene ----------------------------------------------------------
// (The two proof scripts themselves are NOT scanned here: they name the
// banned strings in their own assertion lists, which is the point.)
const integrationFiles = [
  'server/agent/openCodeReview.ts',
  'server/agent/preciseEdit.ts',
  'server/agent/skillsRegistry.ts',
  'server/agent/websiteDeployer.ts',
  'server/agent/apiOrchestrator.ts',
  'server/agent/geminiService.ts',
];
for (const rel of integrationFiles) {
  const src = await fs.readFile(path.join(repoRoot, rel), 'utf-8');
  for (const banned of ['1/9', '9×', 'nine times', 'one-ninth', 'raye-deng']) {
    assert.ok(!src.includes(banned), `${rel} must not contain ${JSON.stringify(banned)}`);
  }
}
const ocrSrc = await fs.readFile(path.join(repoRoot, 'server/agent/openCodeReview.ts'), 'utf-8');
// The OCR module itself must never touch a model key: delegation mode needs
// no LLM configuration. (Other integration files legitimately handle keys;
// this check is scoped to the OCR module only.)
assert.ok(!/API_KEY|apiKey|GEMINI_API|OPENROUTER_API/.test(ocrSrc), 'openCodeReview.ts must not reference a model key');
assert.ok(ocrSrc.includes("['delegate', 'preview']"), 'OCR module must invoke delegate preview');
assert.ok(ocrSrc.includes("['delegate', 'rule'"), 'OCR module must invoke delegate rule');
// Native-mode commands must never be constructed: no 'review'/'scan' as an
// argv element, and no `ocr review` / `ocr scan` invocation in the source.
assert.ok(!/\['(review|scan)'/.test(ocrSrc), 'OCR module must never invoke `ocr review` or `ocr scan`');
assert.ok(!/\bocr (review|scan)\b/.test(ocrSrc), 'OCR module must never invoke native-mode commands');
// The skill text must NOT teach delegation mode or the version floor:
// R1 H4 removed OCR delegation (pinned by test-r1-coders-fixes.ts —
// no caller wires runOcrDelegation into the reviewer brief, the routing
// matrix must not route to the skill, and the skill must say NOT
// AVAILABLE). The old assertion that the skill states the 1.11.1 floor
// is stale: the floor lives in the module (OCR_MIN_VERSION, asserted at
// the top of this proof), and a skill that says the feature is
// unavailable must not teach its version floor as if it were usable.
const registrySrc = await fs.readFile(path.join(repoRoot, 'server/agent/skillsRegistry.ts'), 'utf-8');
assert.ok(registrySrc.includes('open-code-review-delegate'), 'registry must hold the open-code-review-delegate skill');
const skillStart = registrySrc.indexOf("name: 'open-code-review-delegate'");
assert.ok(skillStart >= 0, 'registry must hold the open-code-review-delegate skill');
const skillBlock = registrySrc.slice(skillStart, skillStart + 3000);
assert.ok(skillBlock.includes('NOT AVAILABLE'), 'skill must say OCR delegation is NOT AVAILABLE (R1 H4)');
assert.ok(!skillBlock.includes('1.11.1'), 'skill must not state the 1.11.1 floor (the feature is unavailable; the floor lives in the module)');
console.log('source hygiene: no token-ratio claim, no other OCR project, no model key, delegation commands only, skill says NOT AVAILABLE (R1 H4)');

console.log('\nocr-delegation-proof: PASS');
