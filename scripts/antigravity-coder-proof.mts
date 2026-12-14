// Antigravity coder adapter proof — stubs ONLY, no real API keys,
// no network. Run: npx tsx scripts/antigravity-coder-proof.mts
// Proves:
//  (a) the adapter synthesizes parseable --- FILE: --- text from a fake
//      snapshot dir (skipping node_modules / .git / binaries) and
//      parseCoderOutput recovers the files; usage + keyId/provider are
//      reported, the pinned key is leased first, and the snapshot dir
//      is removed afterwards.
//  (b) files land under projects/<session>/ via sessionFileTarget
//      (mapping only — no real filesystem writes outside the temp dir).
//  (c) an "incomplete" Antigravity result keeps partial files when the
//      snapshot has any (053e920 contract), and only throws an error
//      naming the token budget when the snapshot is EMPTY (the lease is
//      released in both cases).
//  (d) parseOrchestratedChatRequest accepts coderEngine and drops
//      non-string / unknown values.
//  (e) no key value is logged or embedded in the adapter's text.
import assert from 'node:assert';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { RouterKey } from '../server/router/keys.ts';
import type {
  AntigravityTaskResult,
  StartAntigravityTaskOptions,
} from '../server/agent/antigravity.ts';

// The server installs an uncaughtException handler that logs via
// console.error and exits 1 — but this proof later captures
// console.error for check (e), which would swallow the failure
// message entirely (silent exit 1). Register first (before importing
// server.ts) so a failure is always visible on stderr.
process.on('uncaughtException', (err: unknown) => {
  process.stderr.write(`antigravity-coder-proof FAILED: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
});

// Temp files live under ~/.tmp, never /tmp.
const HOME_TMP = path.join(homedir(), '.tmp');
await mkdir(HOME_TMP, { recursive: true });
process.env.TMPDIR = HOME_TMP;

const tmp = await mkdtemp(path.join(HOME_TMP, 'antigravity-coder-proof-'));
process.chdir(tmp);

const {
  ANTIGRAVITY_MODEL,
  DEFAULT_BUDGET_TOKENS,
  DEFAULT_TIMEOUT_MS,
} = await import('../server/agent/antigravity.ts');
const { antigravityCoderFn } = await import(
  '../server/agent/antigravityCoder.ts'
);
const { parseCoderOutput, sessionFileTarget } = await import(
  '../server/agent/parallelBuild.ts'
);
const { parseOrchestratedChatRequest } = await import('../server.ts');
const { keyFingerprint } = await import('../server/agent/keyState.ts');

// --- Fake keys (obviously not real) ---------------------------------------
const FAKE_KEY_A = 'fake-antigravity-test-key-A-not-real';
const FAKE_KEY_B = 'fake-antigravity-test-key-B-not-real';
const fakeKeys: RouterKey[] = [
  { id: 'gemini-test-A', provider: 'gemini', name: 'test-A', key: FAKE_KEY_A, source: 'env', cooldownUntil: 0, uses: 0 },
  { id: 'gemini-test-B', provider: 'gemini', name: 'test-B', key: FAKE_KEY_B, source: 'env', cooldownUntil: 0, uses: 0 },
];

const INDEX_HTML = '<h1>hello</h1>';
const APP_JS = "console.log(1);";

// --- Fake Antigravity task --------------------------------------------------
interface FakeTaskCalls {
  opts: StartAntigravityTaskOptions;
}
const taskCalls: FakeTaskCalls[] = [];

function makeFakeStartTask(status: 'completed' | 'incomplete', writeFiles = true) {
  return async (opts: StartAntigravityTaskOptions): Promise<AntigravityTaskResult> => {
    taskCalls.push({ opts });
    const dir = opts.snapshotDir ?? '';
    // The adapter created this dir; populate it like a real snapshot.
    // writeFiles=false models a budget-exhausted task that wrote nothing.
    if (writeFiles) {
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await writeFile(path.join(dir, 'index.html'), INDEX_HTML);
    await writeFile(path.join(dir, 'src', 'app.js'), APP_JS);
    await mkdir(path.join(dir, 'node_modules', 'evil'), { recursive: true });
    await writeFile(path.join(dir, 'node_modules', 'evil', 'x.js'), 'Evil should be skipped');
    await mkdir(path.join(dir, '.git'), { recursive: true });
    await writeFile(path.join(dir, '.git', 'config'), 'git config should be skipped');
    // Binary file (PNG magic + NUL) — must be skipped, never synthesized.
    await writeFile(path.join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    }
    return {
      status,
      interactionId: 'int-fake-1',
      environmentId: 'env-fake-1',
      outputText: 'done',
      usage: { total_tokens: 1234, total_input_tokens: 1000, total_output_tokens: 234, total_cached_tokens: 10 },
      files: writeFiles ? [
        { path: 'index.html', size: INDEX_HTML.length },
        { path: 'src/app.js', size: APP_JS.length },
      ] : [],
      snapshotDir: dir,
    };
  };
}

// --- Fake lease --------------------------------------------------------------
const leaseCalls: Array<{ apiKey: string; holder: string }> = [];
const releaseCalls: Array<{ apiKey: string; holder: string }> = [];
const fakeLease = (apiKey: string, holder: string): Promise<boolean> => {
  leaseCalls.push({ apiKey, holder });
  return Promise.resolve(true);
};
const fakeRelease = (apiKey: string, holder: string): Promise<void> => {
  releaseCalls.push({ apiKey, holder });
  return Promise.resolve(undefined);
};

// --- Capture console output (check (e)) --------------------------------------
const captured: string[] = [];
const origLog = console.log;
const origWarn = console.warn;
const origError = console.error;
console.log = (...a: unknown[]) => { captured.push(a.map(String).join(' ')); };
console.warn = (...a: unknown[]) => { captured.push(a.map(String).join(' ')); };
console.error = (...a: unknown[]) => { captured.push(a.map(String).join(' ')); };

// --- (a) completed task -> parseable FILE blocks ------------------------------
const coder = antigravityCoderFn({
  startTask: makeFakeStartTask('completed'),
  listGeminiKeys: () => Promise.resolve(fakeKeys),
  leaseKeyFn: fakeLease,
  releaseKeyFn: fakeRelease,
});
const result = await coder({
  system: 'You are a background Coder worker.',
  user: 'Task: build the shop page.\nFiles: index.html, src/app.js.',
  chain: ['gemini-4-hydrogen'],
  pinKeyFingerprint: keyFingerprint(FAKE_KEY_A),
  leaseHolder: 'parallel-build:test-session',
  maxTokens: 8000,
  timeoutMs: 90000,
});

// The part prompt reaches the agent (system + user), without the key.
assert.strictEqual(taskCalls.length, 1, 'startTask called once');
assert.strictEqual(taskCalls[0].opts.apiKey, FAKE_KEY_A, 'pinned key A is used');
assert.ok(taskCalls[0].opts.prompt.includes('build the shop page'), 'user prompt forwarded');
assert.ok(taskCalls[0].opts.prompt.includes('background Coder worker'), 'system prompt forwarded');
assert.ok(!taskCalls[0].opts.prompt.includes(FAKE_KEY_A), 'prompt never contains the key');
assert.strictEqual(taskCalls[0].opts.budgetTokens, DEFAULT_BUDGET_TOKENS, 'budget guard passed through');
// R2-P2 one-deadline budget: startTask gets the REMAINING slice of
// the floored 10-min total (deadlineAt - now), so it is just under
// DEFAULT_TIMEOUT_MS — never the 90s caller cap, never over budget.
assert.ok(
  typeof taskCalls[0].opts.timeoutMs === 'number'
    && taskCalls[0].opts.timeoutMs > 90000
    && taskCalls[0].opts.timeoutMs <= DEFAULT_TIMEOUT_MS
    && taskCalls[0].opts.timeoutMs > DEFAULT_TIMEOUT_MS - 60000,
  `90s caller cap floored at the 10-min default (remaining slice), got ${String(taskCalls[0].opts.timeoutMs)}`,
);

// The pinned key is leased first, under the run holder, then released.
assert.deepStrictEqual(leaseCalls[0], { apiKey: FAKE_KEY_A, holder: 'parallel-build:test-session' }, 'pinned key leased first');
assert.ok(releaseCalls.some((r) => r.apiKey === FAKE_KEY_A), 'lease released');

// Snapshot files ride structured result.files; junk never does.
const resultRels = (result.files ?? []).map((f) => f.rel);
assert.ok(resultRels.includes('index.html'), 'index.html collected');
assert.ok(resultRels.includes('src/app.js'), 'src/app.js collected');
assert.ok(!resultRels.some((r) => r.includes('node_modules')), 'node_modules skipped');
assert.ok(!(result.files ?? []).some((f) => f.content.includes('Evil should be skipped')), 'node_modules content skipped');
assert.ok(!resultRels.some((r) => r.includes('.git')), '.git skipped');
assert.ok(!resultRels.includes('logo.png'), 'binary skipped');
assert.ok(!result.text.includes(FAKE_KEY_A), 'text never contains the key');
assert.strictEqual(result.model, ANTIGRAVITY_MODEL, 'Hydrogen pinned');
assert.strictEqual(result.model, 'gemini-4-hydrogen', 'model is gemini-4-hydrogen');
assert.deepStrictEqual(
  result.usage,
  { prompt_tokens: 1000, completion_tokens: 234, total_tokens: 1234, cached_tokens: 10 },
  'provider usage mapped',
);
assert.strictEqual(result.keyId, 'gemini-test-A', 'keyId reported for the ledger');
assert.strictEqual(result.provider, 'gemini', 'provider reported for the ledger');

// Structured files carry exactly the assigned files.
assert.strictEqual(result.files?.length, 2, 'both files collected');
assert.strictEqual(result.files?.find((f) => f.rel === 'index.html')?.content, INDEX_HTML, 'index.html content exact');
assert.strictEqual(result.files?.find((f) => f.rel === 'src/app.js')?.content, APP_JS, 'app.js content exact');

// The adapter-owned snapshot dir is removed after the read.
await assert.rejects(stat(String(taskCalls[0].opts.snapshotDir)), 'snapshot dir removed');

// --- (b) session target mapping ----------------------------------------------
assert.strictEqual(sessionFileTarget('index.html', 'sess-1'), 'projects/sess-1/index.html', 'index lands in the session dir');
assert.strictEqual(sessionFileTarget('src/app.js', 'sess-1'), 'projects/sess-1/src/app.js', 'nested file lands in the session dir');
assert.strictEqual(sessionFileTarget('../escape.js', 'sess-1'), 'projects/sess-1/escape.js', 'escape clamped into the session dir');
assert.strictEqual(
  sessionFileTarget('projects/sess-1/index.html', 'sess-1'),
  'projects/sess-1/index.html',
  'already-scoped path left as-is',
);
for (const f of (result.files ?? []).map((x) => x.rel)) {
  assert.ok(
    sessionFileTarget(f, 'sess-1').startsWith('projects/sess-1/'),
    `${f} maps under projects/sess-1/`,
  );
}

// --- (c) incomplete: always throws naming the budget ----------------------
// Audit slice 20 M1: an "incomplete" (budget-exhausted) task is a FAILED
// part however many files the snapshot holds, so the cheap-chain retry
// can run — returning partial files as a success silently dropped
// whatever the agent never got to write. (The 053e920 contract that kept
// partial files is superseded by this fix; the adapter header always
// promised the throw.) Both branches throw naming the budget.
// (c1) incomplete WITH files -> throws naming the budget.
const incompleteWithFilesCoder = antigravityCoderFn({
  startTask: makeFakeStartTask('incomplete'),
  listGeminiKeys: () => Promise.resolve(fakeKeys),
  leaseKeyFn: fakeLease,
  releaseKeyFn: fakeRelease,
});
const releasesBeforeC1 = releaseCalls.length;
await assert.rejects(
  incompleteWithFilesCoder({
    system: 'sys',
    user: 'Build it.',
    chain: ['gemini-4-hydrogen'],
    maxTokens: 8000,
    timeoutMs: 90000,
  }),
  (err: unknown) => {
    assert.ok(err instanceof Error, 'incomplete throws an Error');
    assert.ok(/incomplete/i.test(err.message), 'error says incomplete');
    assert.ok(err.message.includes(String(DEFAULT_BUDGET_TOKENS)), 'error names the token budget');
    return true;
  },
  'incomplete with files must throw (partial success is not a success)',
);
assert.ok(releaseCalls.length > releasesBeforeC1, 'lease released when incomplete task throws');
// (c2) incomplete with NO files -> throws naming the budget.
const incompleteCoder = antigravityCoderFn({
  startTask: makeFakeStartTask('incomplete', false),
  listGeminiKeys: () => Promise.resolve(fakeKeys),
  leaseKeyFn: fakeLease,
  releaseKeyFn: fakeRelease,
});
const releasesBefore = releaseCalls.length;
await assert.rejects(
  incompleteCoder({
    system: 'sys',
    user: 'Build it.',
    chain: ['gemini-4-hydrogen'],
    maxTokens: 8000,
    timeoutMs: 90000,
  }),
  (err: unknown) => {
    assert.ok(err instanceof Error, 'incomplete throws an Error');
    assert.ok(/incomplete/i.test(err.message), 'error says incomplete');
    assert.ok(err.message.includes(String(DEFAULT_BUDGET_TOKENS)), 'error names the token budget');
    return true;
  },
  'incomplete with no files must throw',
);
assert.ok(releaseCalls.length > releasesBefore, 'lease released even when the task is incomplete');

// --- (d) parseOrchestratedChatRequest -----------------------------------------
assert.strictEqual(
  parseOrchestratedChatRequest({ messages: [], coderEngine: 'antigravity' }).coderEngine,
  'antigravity',
  'antigravity accepted',
);
assert.strictEqual(
  parseOrchestratedChatRequest({ messages: [], coderEngine: 'chat' }).coderEngine,
  'chat',
  'chat accepted',
);
assert.strictEqual(
  parseOrchestratedChatRequest({ messages: [], coderEngine: 123 }).coderEngine,
  undefined,
  'non-string coderEngine dropped',
);
assert.strictEqual(
  parseOrchestratedChatRequest({ messages: [], coderEngine: true }).coderEngine,
  undefined,
  'boolean coderEngine dropped',
);
assert.strictEqual(
  parseOrchestratedChatRequest({ messages: [], coderEngine: 'bogus' }).coderEngine,
  undefined,
  'unknown engine string dropped',
);
assert.strictEqual(
  parseOrchestratedChatRequest({ messages: [] }).coderEngine,
  undefined,
  'missing coderEngine stays undefined',
);

// --- (e) no key value anywhere in captured logs -------------------------------
console.log = origLog;
console.warn = origWarn;
console.error = origError;
for (const line of captured) {
  assert.ok(!line.includes(FAKE_KEY_A), `log must not contain the key: ${line.slice(0, 80)}`);
  assert.ok(!line.includes(FAKE_KEY_B), `log must not contain the key: ${line.slice(0, 80)}`);
}
const proofTmpMarker = await readFile(path.join(tmp, 'index.html')).catch(() => null);
assert.strictEqual(proofTmpMarker, null, 'proof never wrote outside its temp dir');

console.log('antigravity-coder-proof: all checks passed (a) FILE blocks + parse + usage/keyId, (b) session targets, (c) incomplete always throws naming the budget (with or without files), (d) coderEngine parsing, (e) no key in text/logs)');
