// Round-4 verify/planner cluster.
// H-1 'build' is only a weak frontend signal, beaten by a backend noun;
// M-1 a failed run_command that wrote files still marks the turn mutated
// (executor filesystem snapshot), while a failed command that wrote
// nothing does not; L-1 assets past the 30-asset cap surface their
// unknown bytes as a perf issue (and in the verify brief); L-2 the
// OpenAI loop's mutatedFiles now includes deletes/moves like the Gemini
// loop; L-3 <title> with attributes is not "missing <title>"; L-4
// non-JS inline <script> types are not parsed as JS; L-5 step15-proof
// resets its M2 test override inside a finally; L-6 the generic-400
// retry only fires when the parameter phrase sits next to
// stream_options/include_usage (a bad `model` value no longer misfires).
//
// Run: npx tsx server/agent/__tests__/test-r4-verify.ts (exit 0 = pass)
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r4-verify-'));
process.chdir(tmp);

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';

const { isFrontendBuildPrompt, toolCallMutation, mutatedFilePathForToolCall, isStreamOptionsParamRejection } = await import('../apiOrchestrator.ts');
const { checkSeoOfHtml, checkPerfOfHtml, checkPreviewPage, executeServerTool } = await import('../geminiService.ts');

const failures: string[] = [];
let total = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

// --- H-1: 'build' probe matrix (verbatim cases from the R4 findings) -----
await check('H-1: backend API prompts with build are NOT frontend builds', () => {
  assert.equal(isFrontendBuildPrompt('build a game API'), false);
  assert.equal(isFrontendBuildPrompt('build a store API'), false);
  assert.equal(isFrontendBuildPrompt('build a game API endpoint'), false);
  assert.equal(isFrontendBuildPrompt('build a game database'), false, 'database is a backend noun too');
  assert.equal(isFrontendBuildPrompt('build a store backend'), false);
  assert.equal(isFrontendBuildPrompt('create a store API'), false);
  assert.equal(isFrontendBuildPrompt('add a game API endpoint'), false);
  assert.equal(isFrontendBuildPrompt('build an API'), false);
  assert.equal(isFrontendBuildPrompt('build a REST API'), false);
});
await check('H-1: real frontend prompts still match, incl. a backend mention beside a real signal', () => {
  assert.equal(isFrontendBuildPrompt('build a game'), true);
  assert.equal(isFrontendBuildPrompt('build a store'), true);
  assert.equal(isFrontendBuildPrompt('build a shop page with an API'), true);
  assert.equal(isFrontendBuildPrompt('make a store page that posts to my server'), true);
  assert.equal(isFrontendBuildPrompt('create a shop page with a contact form that calls my endpoint'), true);
  assert.equal(isFrontendBuildPrompt('build a website with an API'), true);
  assert.equal(isFrontendBuildPrompt('add a shop page'), true);
  assert.equal(isFrontendBuildPrompt('দোকান বানাও'), true);
  assert.equal(isFrontendBuildPrompt('গেম বানাও'), true);
  assert.equal(isFrontendBuildPrompt('build a landing page'), true);
  assert.equal(isFrontendBuildPrompt('build a shop website for me'), true);
  assert.equal(isFrontendBuildPrompt('fix the login bug'), false);
  assert.equal(isFrontendBuildPrompt('what is a database?'), false);
  assert.equal(isFrontendBuildPrompt('দোকানে পণ্যের দাম API দিয়ে আনো'), false);
});

// --- M-1 + L-2: the shared mutation helper --------------------------------
await check('M-1/L-2: toolCallMutation — file tools count only on success, with the right file', () => {
  assert.deepEqual(toolCallMutation('write_to_file', { success: true, cleanPath: 'projects/x/index.html' }, { TargetFile: 'other.html' }), { mutated: true, files: ['projects/x/index.html'] }, 'cleanPath wins over args');
  assert.deepEqual(toolCallMutation('write_to_file', { error: 'Access denied' }, { TargetFile: 'data/x.json' }), { mutated: false, files: [] }, 'refused write mutates nothing');
  assert.deepEqual(toolCallMutation('replace_file_content', { success: false }, { TargetFile: 'projects/x/a.html' }), { mutated: false, files: [] });
  assert.deepEqual(toolCallMutation('view_file', { success: true, cleanPath: 'projects/x/index.html' }, { filePath: 'projects/x/index.html' }), { mutated: false, files: [] }, 'reads never mutate');
});
await check('L-2: deletes/moves join mutatedFiles in both loops (shared helper)', () => {
  assert.deepEqual(toolCallMutation('delete_file', { success: true }, { TargetFile: 'projects/x/old.html' }), { mutated: true, files: ['projects/x/old.html'] });
  assert.deepEqual(toolCallMutation('delete_file', { error: 'Access denied' }, { TargetFile: 'projects/x/old.html' }), { mutated: false, files: [] }, 'refused delete mutates nothing');
  assert.deepEqual(toolCallMutation('delete_dir', { success: true }, { DirectoryPath: 'projects/x/old' }), { mutated: true, files: ['projects/x/old'] });
  // R2-P3-S01-M1 (stricter): the move source is recorded too.
  assert.deepEqual(toolCallMutation('move', { success: true }, { SourcePath: 'projects/x/a.html', DestinationPath: 'projects/x/b.html' }), { mutated: true, files: ['projects/x/b.html', 'projects/x/a.html'] });
  assert.equal(mutatedFilePathForToolCall('delete_file', { success: true }, { TargetFile: 'projects/x/old.html' }), 'projects/x/old.html');
  assert.equal(mutatedFilePathForToolCall('move', { success: true }, { DestinationPath: 'projects/x/b.html' }), 'projects/x/b.html');
});
await check('M-1: toolCallMutation — shell commands key on real file changes, not exit code', () => {
  assert.deepEqual(toolCallMutation('run_command', { error: 'Command failed with exit code 1', exitCode: 1, filesChanged: true, changedFiles: ['out.txt'] }, {}), { mutated: true, files: ['out.txt'] }, 'failed command that wrote files mutates');
  assert.deepEqual(toolCallMutation('run_command', { error: 'Command failed with exit code 1', exitCode: 1, filesChanged: false, changedFiles: [] }, {}), { mutated: false, files: [] }, 'failed command that wrote nothing does not mutate');
  assert.deepEqual(toolCallMutation('bash', { stdout: 'hi', exitCode: 0, filesChanged: true, changedFiles: ['dist/app.js'] }, {}), { mutated: true, files: ['dist/app.js'] });
  assert.deepEqual(toolCallMutation('run_command', { status: 'running_in_background', filesChanged: false, changedFiles: [] }, {}), { mutated: true, files: [] }, 'daemon still counts as mutated (writes land after the snapshot window)');
  assert.deepEqual(toolCallMutation('run_command', { error: 'Command refused: …' }, {}), { mutated: false, files: [] }, 'refused command (no snapshot) falls back to the exit-code gate');
  assert.deepEqual(toolCallMutation('run_command', { stdout: 'hi', exitCode: 0 }, {}), { mutated: true, files: [] }, 'successful command without a snapshot still counts (old gate)');
});

// --- M-1: the executor really snapshots the working dir --------------------
await check('M-1: run_command reports filesChanged — write-then-fail, fail-without-write, success', async () => {
  const sessionId = 'r4m1';
  await fs.mkdir(path.join(tmp, 'projects', sessionId), { recursive: true });
  const tool = (cmd: string) => executeServerTool('run_command', { CommandLine: cmd }, () => {}, { sessionId }) as Promise<Record<string, unknown>>;
  const wroteThenFailed = await tool('echo hi > out.txt; exit 1');
  assert.ok(typeof wroteThenFailed.error === 'string' && wroteThenFailed.error.length > 0, `write-then-fail must still report an error, got ${JSON.stringify(wroteThenFailed)}`);
  assert.equal(wroteThenFailed.filesChanged, true, 'write-then-fail must report filesChanged');
  assert.ok(Array.isArray(wroteThenFailed.changedFiles) && (wroteThenFailed.changedFiles as string[]).includes('out.txt'), `changedFiles must include out.txt, got ${JSON.stringify(wroteThenFailed.changedFiles)}`);
  const failedClean = await tool('false');
  assert.ok(typeof failedClean.error === 'string', 'failing command must report an error');
  assert.equal(failedClean.filesChanged, false, 'failed command that wrote nothing must report filesChanged false');
  assert.deepEqual(failedClean.changedFiles, [], 'failed command that wrote nothing must report no changed files');
  const okWrite = await tool('echo ok > ok.txt');
  assert.equal(okWrite.filesChanged, true, 'successful write must report filesChanged');
  assert.ok(Array.isArray(okWrite.changedFiles) && (okWrite.changedFiles as string[]).includes('ok.txt'));
});

// --- L-1: unknown-bytes assets surface as a perf issue ----------------------
const PAGE = (extra: string) =>
  `<!DOCTYPE html><html lang="en"><head><title>T</title><meta name="description" content="d"><meta property="og:title" content="T"></head><body><h1>T</h1><p>Hi.</p>${extra}</body></html>`;
await check('L-1: checkPerfOfHtml flags unknown-bytes assets; known assets stay clean', () => {
  const withUnknown = checkPerfOfHtml(PAGE(''), [{ url: './i0.png', bytes: 100 }], ['./i31.png', './i32.png']);
  assert.ok(withUnknown.issues.some((i) => i.includes('unknown byte sizes') && i.includes('i31.png')), `unknown-bytes issue must name the assets: ${JSON.stringify(withUnknown.issues)}`);
  assert.ok(withUnknown.issues.some((i) => i.includes('understates')), 'issue must say the weight understates the real total');
  assert.deepEqual(checkPerfOfHtml(PAGE(''), [{ url: './i0.png', bytes: 100 }]).issues, [], 'no unknown assets means no issue');
  assert.deepEqual(checkPerfOfHtml(PAGE(''), [{ url: './i0.png', bytes: 100 }], []).issues, [], 'explicit empty unknown list means no issue');
});
await check('L-1: checkPreviewPage surfaces the 5 HEAD-only assets as a perf issue (single-page: reported, not failed)', async () => {
  const imgs = Array.from({ length: 35 }, (_, i) => `<img src="./i${String(i)}.png" alt="x" width="10" height="10" loading="lazy">`).join('');
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (url: unknown, opts?: { method?: string }) => {
    const u = String(url);
    if (opts?.method === 'HEAD') return Promise.resolve(new Response(null, { status: 200 }));
    if (/\/i\d+\.png$/.test(u)) return Promise.resolve(new Response('x'.repeat(100), { status: 200, headers: { 'content-type': 'image/png' } }));
    return Promise.resolve(new Response(PAGE(imgs)));
  };
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', true);
    assert.equal(r.assetsWithUnknownBytes?.length, 5, 'the 5 HEAD-only assets must be reported as unknown-bytes');
    assert.ok(r.perfIssues.some((i) => i.includes('unknown byte sizes')), `perfIssues must surface the unknown bytes: ${JSON.stringify(r.perfIssues)}`);
    assert.equal(r.ok, true, 'single-page mode stays report-only for perf');
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});

// --- L-3: <title> with attributes -------------------------------------------
await check('L-3: <title> with attributes is present; missing/empty still flagged', () => {
  const good = (title: string) => checkSeoOfHtml(`<!DOCTYPE html><html><head>${title}<meta name="description" content="d"><meta property="og:title" content="T"></head><body><h1>T</h1></body></html>`);
  assert.deepEqual(good('<title lang="en">Hi</title>'), [], 'title with attributes must not be "missing"');
  assert.deepEqual(good('<title>Hi</title>'), [], 'bare title still passes');
  assert.ok(good('<title lang="en"></title>').includes('missing <title>'), 'empty title is still missing');
  assert.ok(good('').includes('missing <title>'), 'absent title is still missing');
});

// --- L-4: non-JS inline <script> types --------------------------------------
await check('L-4: text/babel and text/plain inline scripts are skipped; real JS still checked', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (url: unknown) => {
    const u = String(url);
    if (u.includes('babel')) return Promise.resolve(new Response(PAGE('<script type="text/babel">function (</script>')));
    if (u.includes('plain')) return Promise.resolve(new Response(PAGE('<script type="text/plain">function (</script>')));
    if (u.includes('jsonld')) return Promise.resolve(new Response(PAGE('<script type="application/ld+json">{"a": }</script>')));
    return Promise.resolve(new Response(PAGE('<script>function (</script>')));
  };
  try {
    for (const kind of ['babel', 'plain', 'jsonld']) {
      const r = await checkPreviewPage(`http://127.0.0.1:3000/projects/x/${kind}.html`, `/projects/x/${kind}.html`, false);
      assert.deepEqual(r.syntaxErrors, [], `${kind} script must not be parsed as JS`);
      assert.equal(r.ok, true, `${kind} page must verify OK`);
    }
    const bad = await checkPreviewPage('http://127.0.0.1:3000/projects/x/bad.html', '/projects/x/bad.html', false);
    assert.ok(bad.syntaxErrors.length > 0, 'a genuinely broken inline JS script must still fail');
    assert.equal(bad.ok, false);
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
  }
});

// --- L-5: step15-proof resets inside a finally -------------------------------
await check('L-5: step15-proof resets the M2 test override inside a finally', async () => {
  const proofSrc = await fs.readFile(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../scripts/step15-proof.mts'), 'utf-8');
  assert.ok(/finally\s*\{[\s\S]*?setRouterKnownModelsForTests\(null\)/.test(proofSrc), 'setRouterKnownModelsForTests(null) must sit inside a finally block');
  assert.ok(!/^setRouterKnownModelsForTests\(null\);$/m.test(proofSrc), 'no bare top-level reset may remain outside a finally');
});

// --- L-6: generic-400 retry needs the field next to the phrase --------------
await check('L-6: generic 400 about stream_options retries; a bad model value does not misfire', () => {
  assert.equal(isStreamOptionsParamRejection(400, "Invalid parameter: 'stream_options' is not supported by this model"), true);
  assert.equal(isStreamOptionsParamRejection(400, 'Unknown parameter: stream_options'), true);
  assert.equal(isStreamOptionsParamRejection(422, 'unsupported option include_usage for this endpoint'), true);
  assert.equal(isStreamOptionsParamRejection(400, "Invalid parameter: 'model' is not a valid model ID"), false, 'bad model value must not misfire the stream_options retry');
  assert.equal(isStreamOptionsParamRejection(400, 'Invalid parameter: temperature must be between 0 and 2'), false, 'bad temperature must not misfire either');
  assert.equal(isStreamOptionsParamRejection(400, 'Invalid parameter'), false, 'a fieldless generic rejection no longer retries (falls through to rotation)');
  assert.equal(isStreamOptionsParamRejection(500, "Invalid parameter: 'stream_options' is not supported"), false, 'only 400/422 count');
  assert.equal(isStreamOptionsParamRejection(400, 'stream_options is not supported'), false, 'naming the field without a parameter phrase is the other branch, not this one');
});

console.log(`test-r4-verify: ${String(total - failures.length)}/${String(total)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  FAIL: ${f}`);
  process.exit(1);
}
