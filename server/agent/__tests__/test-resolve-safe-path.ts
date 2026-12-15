// resolveSafePath absolute-path fix (2026-12-02): the old code stripped
// the leading slash and re-rooted every path under process.cwd(), so an
// absolute path /opt/render/project/src/index.html became
// /opt/render/project/opt/render/project/src/index.html (doubled) and
// view_file failed 4x with ENOENT in the user's fresh-chat re-proof.
// Absolute paths now resolve as-is; a path escaping the workspace is
// refused, never re-rooted or read.
//
// resolveSafePath is module-local, so the tests exercise it through
// executeServerTool. The test chdirs to a temp dir (the stand-in for
// /opt/render/project) and uses absolute paths under it — the exact live
// shape: cwd=<tmp>, file=<tmp>/src/index.html.
//
// Run: npx tsx server/agent/__tests__/test-resolve-safe-path.ts (exit 0 = pass)
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { KeyConfig } from '../apiOrchestrator.ts';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-resolve-safe-path-'));
const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-resolve-safe-path-outside-'));
await fs.mkdir(path.join(tmp, 'src'), { recursive: true });
await fs.mkdir(path.join(tmp, 'projects', 'session_test'), { recursive: true });
// Fixture: the live case — cwd is <tmp> (like /opt/render/project) and
// the model reads <tmp>/src/index.html by its absolute path.
await fs.writeFile(path.join(tmp, 'src', 'index.html'), '<!DOCTYPE html>\n<html><body>tea shop marker</body></html>\n', 'utf-8');
await fs.writeFile(path.join(tmp, 'projects', 'session_test', 'app.txt'), 'session app marker\n', 'utf-8');
// R5 N1 fixture: a relative `src/index.html` re-roots into the session,
// so the session needs its own src/index.html with a distinct marker.
await fs.mkdir(path.join(tmp, 'projects', 'session_test', 'src'), { recursive: true });
await fs.writeFile(path.join(tmp, 'projects', 'session_test', 'src', 'index.html'), '<!DOCTYPE html>\n<html><body>session src marker</body></html>\n', 'utf-8');
// M96 fixtures: a file to move, and an empty session dir to delete.
await fs.writeFile(path.join(tmp, 'src', 'move-me.txt'), 'move me\n', 'utf-8');
await fs.mkdir(path.join(tmp, 'projects', 'session_test', 'old-dir'), { recursive: true });
// A file OUTSIDE the workspace whose content must never leak out.
const outsideFile = path.join(outsideDir, 'secret.txt');
await fs.writeFile(outsideFile, 'outside-marker-must-never-leak\n', 'utf-8');
process.chdir(tmp);

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
// SSRF test-suffix allowance (ssrfFetch): the fake-endpoint-*.test
// model hosts below skip DNS only under NODE_ENV=test on a
// non-deployed host. The suite runner pins this; set it here too
// so the file also passes standalone.
process.env.NODE_ENV = 'test';
delete process.env.RENDER;
delete process.env.RENDER_EXTERNAL_URL;

const { executeServerTool } = await import('../geminiService.ts');

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  return executeServerTool(name, args, () => {}, { sessionId: 'session_test' });
}
// M95: the same call with a non-legacy pairingId — the ownership guard
// path must produce the same outcome as the legacy calls above. The
// session id stays 'session_test' here only for paths OUTSIDE projects/
// (no session claim involved); session-scoped paths use a fresh id in
// the move/delete_dir checks below, since 'session_test' is already
// claimed by the legacy owner in this process.
async function callToolPaired(name: string, args: Record<string, unknown>): Promise<unknown> {
  return executeServerTool(name, args, () => {}, { sessionId: 'session_test', pairingId: 'test-pairing-nonlegacy' });
}
function errText(r: unknown): string {
  return !!r && typeof r === 'object' && typeof (r as Record<string, unknown>).error === 'string'
    ? (r as Record<string, string>).error
    : '';
}
function asString(r: unknown): string {
  return typeof r === 'string' ? r : JSON.stringify(r);
}

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

// --- The exact live case ---------------------------------------------------
await check('live case: view_file absolute in-cwd path reads the file (no doubling)', async () => {
  const abs = path.join(tmp, 'src', 'index.html');
  const r = await callTool('view_file', { AbsolutePath: abs });
  assert.equal(errText(r), '', `expected no error, got ${asString(r)}`);
  assert.ok(asString(r).includes('tea shop marker'), `expected file content, got ${asString(r)}`);
});

await check('view_file absolute in-cwd nested project file reads', async () => {
  const abs = path.join(tmp, 'projects', 'session_test', 'app.txt');
  const r = await callTool('view_file', { AbsolutePath: abs });
  assert.equal(errText(r), '', `expected no error, got ${asString(r)}`);
  assert.ok(asString(r).includes('session app marker'), `expected file content, got ${asString(r)}`);
});

await check('view_file missing absolute in-cwd file reports the CORRECT path (not doubled)', async () => {
  const abs = path.join(tmp, 'src', 'missing.html');
  const r = await callTool('view_file', { AbsolutePath: abs });
  const e = errText(r);
  assert.ok(e.includes('/src/missing.html'), `expected the true path in the error, got ${e}`);
  // The OS error legitimately names the true absolute path once; a
  // doubled path would name the temp dir TWICE (…/<tmp>/<tmp>/src/…).
  assert.equal(e.split(tmp).length - 1, 1, `error must name the temp dir once, not doubled, got ${e}`);
});

// R5 N1 (deliberate, post-dates the old form of this check): EVERY
// relative path re-roots into projects/<session>/ — a relative
// `src/index.html` now reads the SESSION's file, never the repo-root
// site source the old check pinned. Repo source stays readable by the
// owner through its absolute path (live-case checks above).
await check('view_file relative path routes into the session (R5 N1)', async () => {
  const r = await callTool('view_file', { AbsolutePath: 'src/index.html' });
  assert.equal(errText(r), '', `expected no error, got ${asString(r)}`);
  assert.ok(asString(r).includes('session src marker'), `expected the session file, got ${asString(r)}`);
  assert.ok(!asString(r).includes('tea shop marker'), `must not return the repo-root file, got ${asString(r)}`);
});

// --- Escapes are refused, never re-rooted or read --------------------------
await check('view_file absolute path OUTSIDE cwd is refused (no leak)', async () => {
  const r = await callTool('view_file', { AbsolutePath: outsideFile });
  const e = errText(r);
  assert.ok(e.includes('Access denied'), `expected Access denied, got ${asString(r)}`);
  assert.ok(!asString(r).includes('outside-marker-must-never-leak'), 'outside content must never leak');
});

await check('view_file relative traversal outside cwd is refused', async () => {
  const r = await callTool('view_file', { AbsolutePath: '../../etc/passwd' });
  assert.ok(errText(r).includes('Access denied'), `expected Access denied, got ${asString(r)}`);
});

await check('M95 paired: view_file absolute in-cwd REPO-SOURCE path is refused with a non-legacy pairingId (owner-only since the similar-bugs fix)', async () => {
  const abs = path.join(tmp, 'src', 'index.html');
  const r = await callToolPaired('view_file', { AbsolutePath: abs });
  const e = errText(r);
  assert.ok(e.includes('Access denied'), `expected Access denied, got ${asString(r)}`);
  assert.ok(!asString(r).includes('tea shop marker'), 'repo-source content must never leak to a non-owner');
});

await check('M95 paired: view_file absolute OUTSIDE cwd is refused with a non-legacy pairingId (no leak)', async () => {
  const r = await callToolPaired('view_file', { AbsolutePath: outsideFile });
  const e = errText(r);
  assert.ok(e.includes('Access denied'), `expected Access denied, got ${asString(r)}`);
  assert.ok(!asString(r).includes('outside-marker-must-never-leak'), 'outside content must never leak');
});

await check('read_multiple_files absolute outside cwd is refused per file', async () => {
  const r = await callTool('read_multiple_files', { FilePaths: [outsideFile, path.join(tmp, 'src', 'index.html')] });
  const files = (r as { files?: Array<{ path: string; error?: string; content?: string }> }).files ?? [];
  assert.equal(files.length, 2, JSON.stringify(r));
  assert.ok(files[0].error?.includes('Access denied'), `outside file must be refused, got ${JSON.stringify(files[0])}`);
  assert.ok(!JSON.stringify(files[0]).includes('outside-marker-must-never-leak'), 'outside content must never leak');
  assert.ok(files[1].content?.includes('tea shop marker'), `in-cwd file must still read, got ${JSON.stringify(files[1])}`);
});

// --- Writes: absolute as-is, relative routing unchanged ---------------------
await check('write_to_file absolute in-cwd path writes as-is (no projects/ re-routing)', async () => {
  const abs = path.join(tmp, 'custom.html');
  const html = '<!DOCTYPE html>\n<html><head><title>C</title></head><body>custom</body></html>\n';
  const r = await callTool('write_to_file', { TargetFile: abs, CodeContent: html });
  assert.equal(errText(r), '', `expected no error, got ${asString(r)}`);
  assert.equal((r as Record<string, unknown>).path, '/custom.html', `expected /custom.html, got ${asString(r)}`);
  assert.equal(await fs.readFile(abs, 'utf-8'), html);
  assert.ok(!(await fs.stat(path.join(tmp, 'projects', 'custom.html')).catch(() => null)), 'must NOT land under projects/');
});

await check('write_to_file relative bare index.html routes to projects/<session>/ (C1)', async () => {
  const html = '<!DOCTYPE html>\n<html><head><title>T</title></head><body>routed</body></html>\n';
  const r = await callTool('write_to_file', { TargetFile: 'index.html', CodeContent: html });
  assert.equal(errText(r), '', `expected no error, got ${asString(r)}`);
  assert.equal((r as Record<string, unknown>).path, '/projects/session_test/index.html', `expected /projects/session_test/index.html, got ${asString(r)}`);
  assert.ok(await fs.readFile(path.join(tmp, 'projects', 'session_test', 'index.html'), 'utf-8').then((c) => c.includes('routed')).catch(() => false), 'routed file must exist under projects/<session>/');
  assert.ok(!(await fs.stat(path.join(tmp, 'projects', 'index.html')).catch(() => null)), 'must NOT land in the global projects/ dir');
});

await check('write_to_file relative page.html routes to projects/<session>/ (C1)', async () => {
  const html = '<!DOCTYPE html>\n<html><head><title>P</title></head><body>page</body></html>\n';
  const r = await callTool('write_to_file', { TargetFile: 'page.html', CodeContent: html });
  assert.equal(errText(r), '', `expected no error, got ${asString(r)}`);
  assert.equal((r as Record<string, unknown>).path, '/projects/session_test/page.html', `expected /projects/session_test/page.html, got ${asString(r)}`);
});

await check('replace_file_content absolute in-cwd path edits the file', async () => {
  const abs = path.join(tmp, 'src', 'index.html');
  const r = await callTool('replace_file_content', { TargetFile: abs, TargetContent: 'tea shop marker', ReplacementContent: 'edited marker' });
  assert.equal(errText(r), '', `expected no error, got ${asString(r)}`);
  assert.ok((await fs.readFile(abs, 'utf-8')).includes('edited marker'), 'file must contain the replacement');
});

await check('delete_file absolute in-cwd path deletes the file', async () => {
  const abs = path.join(tmp, 'projects', 'session_test', 'app.txt');
  const r = await callTool('delete_file', { TargetFile: abs });
  assert.equal(errText(r), '', `expected no error, got ${asString(r)}`);
  assert.ok(!(await fs.stat(abs).catch(() => null)), 'file must be gone');
});

await check('list_dir absolute in-cwd path lists the directory', async () => {
  const r = await callTool('list_dir', { DirectoryPath: path.join(tmp, 'src') });
  assert.equal(errText(r), '', `expected no error, got ${asString(r)}`);
  const names = ((r as { items?: Array<{ name: string }> }).items ?? []).map((i) => i.name);
  assert.ok(names.includes('index.html'), `expected index.html in the listing, got ${JSON.stringify(names)}`);
});

// --- Search roots: no confinement escape ------------------------------------
await check('grep_search absolute OUTSIDE cwd is refused (never a grep root)', async () => {
  const r = await callTool('grep_search', { Pattern: 'outside-marker', SearchPath: outsideDir });
  assert.ok(errText(r).includes('Access denied'), `expected Access denied, got ${asString(r)}`);
  assert.ok(!asString(r).includes('outside-marker-must-never-leak'), 'outside content must never leak');
});

await check('grep_search absolute in-cwd path still searches', async () => {
  const r = await callTool('grep_search', { Pattern: 'edited marker', SearchPath: path.join(tmp, 'src', 'index.html') });
  assert.equal(errText(r), '', `expected no error, got ${asString(r)}`);
  assert.equal((r as { count?: number }).count, 1, `expected 1 match, got ${asString(r)}`);
});

await check('find_by_name absolute OUTSIDE cwd is refused (never a find root)', async () => {
  const r = await callTool('find_by_name', { Pattern: 'secret.txt', SearchDirectory: outsideDir });
  assert.ok(errText(r).includes('Access denied'), `expected Access denied, got ${asString(r)}`);
});

await check('find_by_name absolute in-cwd dir still searches', async () => {
  const r = await callTool('find_by_name', { Pattern: 'index.html', SearchDirectory: path.join(tmp, 'src') });
  assert.equal(errText(r), '', `expected no error, got ${asString(r)}`);
  assert.ok(((r as { files?: string[] }).files ?? []).some((f) => f.endsWith('src/index.html')), `expected src/index.html, got ${asString(r)}`);
});

// --- M96: move (both ends) + delete_dir absolute-path coverage -------------
await check('move absolute source OUTSIDE cwd is refused (file stays put)', async () => {
  const r = await callTool('move', { SourcePath: outsideFile, DestinationPath: path.join(tmp, 'src', 'moved-secret.txt') });
  assert.ok(errText(r).includes('Access denied'), `expected Access denied, got ${asString(r)}`);
  assert.equal(await fs.readFile(outsideFile, 'utf-8'), 'outside-marker-must-never-leak\n', 'outside source must survive');
  assert.ok(!(await fs.stat(path.join(tmp, 'src', 'moved-secret.txt')).catch(() => null)), 'destination must not be created');
});

await check('move absolute destination OUTSIDE cwd is refused (source stays put)', async () => {
  const src = path.join(tmp, 'src', 'move-me.txt');
  const dest = path.join(outsideDir, 'moved.txt');
  const r = await callTool('move', { SourcePath: src, DestinationPath: dest });
  assert.ok(errText(r).includes('Access denied'), `expected Access denied, got ${asString(r)}`);
  assert.equal(await fs.readFile(src, 'utf-8'), 'move me\n', 'in-cwd source must survive');
  assert.ok(!(await fs.stat(dest).catch(() => null)), 'outside destination must not be created');
});

await check('move absolute in-cwd source to absolute in-cwd dest succeeds', async () => {
  const src = path.join(tmp, 'src', 'move-me.txt');
  const dest = path.join(tmp, 'src', 'moved.txt');
  const r = await callTool('move', { SourcePath: src, DestinationPath: dest });
  assert.equal(errText(r), '', `expected no error, got ${asString(r)}`);
  assert.equal(await fs.readFile(dest, 'utf-8'), 'move me\n', 'moved content must arrive intact');
  assert.ok(!(await fs.stat(src).catch(() => null)), 'source must be gone after the move');
});

await check('delete_dir absolute OUTSIDE cwd is refused', async () => {
  const r = await callTool('delete_dir', { DirectoryPath: outsideDir });
  assert.ok(errText(r).includes('Access denied'), `expected Access denied, got ${asString(r)}`);
  assert.ok(await fs.stat(outsideDir).then(() => true).catch(() => false), 'outside dir must survive');
});

await check('delete_dir absolute inside cwd but outside projects/ is refused', async () => {
  const r = await callTool('delete_dir', { DirectoryPath: path.join(tmp, 'src') });
  assert.ok(errText(r).includes('Protected'), `expected a Protected refusal, got ${asString(r)}`);
  assert.ok(await fs.stat(path.join(tmp, 'src', 'index.html')).then(() => true).catch(() => false), 'src/ must survive');
});

await check('delete_dir absolute inside own session succeeds', async () => {
  const dir = path.join(tmp, 'projects', 'session_test', 'old-dir');
  const r = await callTool('delete_dir', { DirectoryPath: dir });
  assert.equal(errText(r), '', `expected no error, got ${asString(r)}`);
  assert.ok(!(await fs.stat(dir).catch(() => null)), 'session dir must be gone');
});

// --- Analyze-phase death guard (loop-level) -------------------------------
// The turn in the live re-proof died BEFORE omo_coordinate: repeated
// failed view_file calls, zero files, no error to the user (Preview:
// "no project built yet"). The parallel-coder guard never fires there
// because the coders never ran. Drive streamOpenAICompatible with a
// stubbed endpoint (same harness as test-r1-verify-deploy.ts): the model
// keeps calling view_file on a missing absolute path, then gives up in
// text. The turn must end with an honest failure naming the tool —
// not silence.
{
  const { streamOpenAICompatible, newTurnCheckpoint, isEscalateToOpenRouterError } = await import('../apiOrchestrator.ts');
  const { newTurnUsage } = await import('../usage.ts');
  const buildPrompt = 'Build a small complete landing page for a tea shop in Rangpur with a hero, a menu section, a contact section, and a working mobile layout';
  const missingAbs = path.join(tmp, 'src', 'missing.html');
  const sseTool = (id: string): string => [
    `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"${id}","type":"function","function":{"name":"view_file","arguments":"{\\"AbsolutePath\\":\\"${missingAbs.replace(/\\/g, '\\\\')}\\"}"}}]}}]}`,
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":100,"completion_tokens":20}}',
    'data: [DONE]',
    '',
  ].join('\n');
  const sseText = (content: string): string => [
    `data: {"choices":[{"delta":{"content":${JSON.stringify(content)}}}]}`,
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":10}}',
    'data: [DONE]',
    '',
  ].join('\n');

  // (2026-12-02 escalation fix) On a non-OpenRouter key the guard no
  // longer lets the loop run on to the honest-failure guard: after 3
  // failed tool calls it throws EscalateToOpenRouterError and the outer
  // key loop rotates to an OpenRouter key. The direct call surfaces the
  // throw — the turn escalates instead of ending silently, never to
  // Hydrogen.
  await check('loop guard: 3 failed reads on a non-OpenRouter key escalate to OpenRouter (never Hydrogen)', async () => {
    // A20 M17: escalation needs a VERIFIED :free model — seed the catalog
    // so the guard has a target (cold boot with an empty catalog skips
    // escalation; see the M17 cold-boot check below).
    const { setCatalogIdsForTests } = await import('../modelChain.ts');
    setCatalogIdsForTests(['google/gemma-4-31b-it:free']);
    const origFetch = globalThis.fetch;
    let calls = 0;
    (globalThis as { fetch: typeof fetch }).fetch = (() => {
      const n = calls++;
      const body = n < 4 ? sseTool(`call_loop_${String(n)}`) : sseText(n < 6 ? 'I could not read the file.' : 'Giving up.');
      return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    });
    try {
      await streamOpenAICompatible(
        'https://fake-endpoint-r1.test/v1/chat/completions',
        'fake-key',
        'auto:fast',
        {},
        [{ role: 'user', content: buildPrompt }],
        'general',
        () => {},
        { sessionId: 'session_test' },
        { sessionId: 'session_test' },
        buildPrompt,
        buildPrompt,
        undefined,
        true,
        undefined,
        newTurnUsage('resolve-safe-path-loop'),
        newTurnCheckpoint(),
      );
      assert.fail('expected EscalateToOpenRouterError after 3 failed tool calls');
    } catch (e) {
      assert.ok(isEscalateToOpenRouterError(e), `expected EscalateToOpenRouterError, got ${e instanceof Error ? e.message : String(e)}`);
      assert.strictEqual(e.model, 'google/gemma-4-31b-it:free');
      assert.ok(!/hydrogen/i.test(e.message), `escalation must never name Hydrogen, got ${e.message}`);
    } finally {
      setCatalogIdsForTests(null);
      globalThis.fetch = origFetch;
    }
  });

  // Same stub, OpenRouter key: the escalation switches the model in
  // place (no rotation, no throw), the loop runs on, and the post-loop
  // guard still ends the turn with the honest failure naming view_file.
  await check('loop guard: on an OpenRouter key the escalation switches in place and repeated failed reads still end with an honest error', async () => {
    // A20 M17: same seeding as the check above — the in-place switch
    // needs a verified :free model in the cheap chain.
    const { setCatalogIdsForTests } = await import('../modelChain.ts');
    setCatalogIdsForTests(['google/gemma-4-31b-it:free']);
    const origFetch = globalThis.fetch;
    let calls = 0;
    const models: string[] = [];
    const orKey: KeyConfig = {
      id: 'test-or-key', provider: 'openrouter', name: 'Test OpenRouter', apiKey: 'fake-key',
      model: 'probe-model', isActive: true, rpmLimit: 15,
    };
    (globalThis as { fetch: typeof fetch }).fetch = ((_url: string | URL, init?: RequestInit) => {
      try {
        const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
        if (typeof parsed.model === 'string') models.push(parsed.model);
      } catch { /* non-JSON body: ignore */ }
      const n = calls++;
      const body = n < 4 ? sseTool(`call_loop_or_${String(n)}`) : sseText(n < 6 ? 'I could not read the file.' : 'Giving up.');
      return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    }) as typeof fetch;
    try {
      const text = await streamOpenAICompatible(
        'https://fake-endpoint-r1.test/v1/chat/completions',
        'fake-key',
        'auto:fast',
        {},
        [{ role: 'user', content: buildPrompt }],
        'general',
        () => {},
        { sessionId: 'session_test' },
        { sessionId: 'session_test' },
        buildPrompt,
        buildPrompt,
        orKey,
        true,
        undefined,
        newTurnUsage('resolve-safe-path-loop-or'),
        newTurnCheckpoint(),
      );
      assert.ok(models.length >= 4, `expected the loop to run on past 3 failures, got ${String(models.length)} rounds`);
      assert.ok(models.includes('google/gemma-4-31b-it:free'), `expected an in-place switch to gemma, got ${models.join(', ')}`);
      for (const m of models) assert.ok(!/hydrogen/i.test(m), `no request may name Hydrogen, got model=${m}`);
      assert.ok(text.includes('Build failed before writing any files'), `expected the honest failure, got ${text.slice(0, 500)}`);
      assert.ok(text.includes('view_file'), `expected the failed tool named, got ${text.slice(0, 500)}`);
    } finally {
      setCatalogIdsForTests(null);
      globalThis.fetch = origFetch;
    }
  });

  // A20 M17 (cold boot): with an EMPTY catalog there is no verified
  // :free model, so the guard must skip escalation entirely — no throw,
  // no in-place switch — and the turn ends with the honest failure
  // naming view_file instead of escalating to an unverified hardcoded id.
  await check('loop guard: cold boot (no verified :free model) skips escalation and ends with the honest failure', async () => {
    const { setCatalogIdsForTests } = await import('../modelChain.ts');
    setCatalogIdsForTests(null);
    const origFetch = globalThis.fetch;
    let calls = 0;
    (globalThis as { fetch: typeof fetch }).fetch = (() => {
      const n = calls++;
      const body = n < 4 ? sseTool(`call_loop_cold_${String(n)}`) : sseText(n < 6 ? 'I could not read the file.' : 'Giving up.');
      return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    });
    try {
      const text = await streamOpenAICompatible(
        'https://fake-endpoint-r1.test/v1/chat/completions',
        'fake-key',
        'auto:fast',
        {},
        [{ role: 'user', content: buildPrompt }],
        'general',
        () => {},
        { sessionId: 'session_test' },
        { sessionId: 'session_test' },
        buildPrompt,
        buildPrompt,
        undefined,
        true,
        undefined,
        newTurnUsage('resolve-safe-path-loop-cold'),
        newTurnCheckpoint(),
      );
      assert.ok(!/hydrogen/i.test(text), `no Hydrogen may be named, got ${text.slice(0, 500)}`);
      assert.ok(text.includes('Build failed before writing any files'), `expected the honest failure, got ${text.slice(0, 500)}`);
      assert.ok(text.includes('view_file'), `expected the failed tool named, got ${text.slice(0, 500)}`);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await check('loop guard: ONE failed probe followed by a question does NOT trip it', async () => {
    const origFetch = globalThis.fetch;
    let calls = 0;
    (globalThis as { fetch: typeof fetch }).fetch = (() => {
      const n = calls++;
      const body = n === 0 ? sseTool('call_loop_once') : sseText('Which file do you mean?');
      return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    });
    try {
      const text = await streamOpenAICompatible(
        'https://fake-endpoint-r1.test/v1/chat/completions',
        'fake-key',
        'auto:fast',
        {},
        [{ role: 'user', content: buildPrompt }],
        'general',
        () => {},
        { sessionId: 'session_test' },
        { sessionId: 'session_test' },
        buildPrompt,
        buildPrompt,
        undefined,
        true,
        undefined,
        newTurnUsage('resolve-safe-path-loop-once'),
        newTurnCheckpoint(),
      );
      assert.ok(!text.includes('Build failed before writing any files'), `single failure must not trip the guard, got ${text.slice(0, 500)}`);
      assert.ok(text.includes('Which file do you mean?'), `expected the question to survive, got ${text.slice(0, 500)}`);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
}

// --- Cleanup ------------------------------------------------------------------
await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
await fs.rm(outsideDir, { recursive: true, force: true }).catch(() => {});

if (failures.length > 0) {
  console.error(`resolve-safe-path: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`resolve-safe-path: all ${String(checks)} checks passed`);
