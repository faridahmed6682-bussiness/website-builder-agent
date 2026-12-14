/**
 * Similar-bugs fix proofs (H1, M15, M16, L4, L5, L6, L12, L13, L14, M8).
 *
 * Run: npx tsx server/agent/__tests__/test-similar-bugs-orchestrator.ts
 * Repo style: standalone, node:assert, temp cwd, no network.
 * Run from the repo root.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Env is read at call time by some imported modules — set inert test values
// before the imports.
process.env.SERVER_AUTH_TOKEN = 'test-token-for-similar-bugs';
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
delete process.env.BROWSER_WORKER_URL;
delete process.env.BROWSER_WORKER_KEY;
process.env.NODE_ENV = 'test';

// Temp cwd with a real projects/ dir. chdir BEFORE importing: several
// modules resolve session dirs from process.cwd().
const repoRoot = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'similar-bugs-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const {
  toolResultHasError,
  formatStepResultOutput,
  axeScanFingerprint,
  sessionHasPriorBuild,
  collectSessionWorkspaceNotes,
  buildReviewBrief,
  shellWrittenChars,
  executeToolWithLiveEvents,
  emitActionStep,
} = await import('../apiOrchestrator.js');
const { resolveEditFile, getCachedToolResult, setCachedToolResult } = await import('../directTools.js');
const { runAislopGate, hasScoreableJsTsFiles } = await import('../verifyGates.js');
const { splitPlanIntoParts, runParallelCoders } = await import('../parallelBuild.js');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks++;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

function bumpMtime(file: string, ms: number): void {
  const atime = new Date(ms);
  const mtime = new Date(ms);
  fs.utimesSync(file, atime, mtime);
}

// ---------------------------------------------------------------------------
// H1 + L13: failure signals that carry no `error` / `success` field
// ---------------------------------------------------------------------------
await check('H1 toolResultHasError: verify_live_preview ok:false is an error, ok:true is not', () => {
  assert.strictEqual(toolResultHasError('verify_live_preview', { ok: false }), true);
  assert.strictEqual(toolResultHasError('verify_live_preview', { ok: true, status: 200 }), false);
  assert.strictEqual(toolResultHasError('verify_live_preview', { ok: false, error: 'fetch failed' }), true);
});

await check('L13 toolResultHasError: detect_secrets safe:false is an error, safe:true is not', () => {
  assert.strictEqual(toolResultHasError('detect_secrets', { safe: false, detectedCount: 2 }), true);
  assert.strictEqual(toolResultHasError('detect_secrets', { safe: true, detectedCount: 0 }), false);
});

await check('H1/L13 toolResultHasError: classic signals still work, plain results do not error', () => {
  assert.strictEqual(toolResultHasError('compile_applet', { success: false }), true);
  assert.strictEqual(toolResultHasError('compile_applet', { error: 'boom' }), true);
  assert.strictEqual(toolResultHasError('compile_applet', { success: true }), false);
  assert.strictEqual(toolResultHasError('view_file', { content: 'hi' }), false);
});

await check('H1 formatStepResultOutput: failed preview carries the failure brief, not silence', () => {
  const out = formatStepResultOutput('verify_live_preview', {
    ok: false,
    status: 200,
    url: '/projects/s1/index.html',
    brokenAssets: [{ url: 'missing.js', status: 404 }],
    placeholderMarkers: ['TODO'],
    jsSyntaxErrors: [],
    syntaxErrors: [],
    seoIssues: [],
    a11yIssues: [],
    perfIssues: [],
    pages: [],
  }, true);
  assert.ok(out, 'expected step output for a failed preview');
  assert.ok(out.includes('FAILED'), `brief must say FAILED: ${out}`);
  assert.ok(out.includes('missing.js'), `brief must name the broken asset: ${out}`);
  assert.ok(out.includes('TODO'), `brief must name the placeholder marker: ${out}`);
});

await check('H1 formatStepResultOutput: passing preview names the check', () => {
  const out = formatStepResultOutput('verify_live_preview', { ok: true, status: 200, assetsCheckedCount: 3 }, false);
  assert.ok(out && out.includes('Preview OK'), `expected a Preview OK line: ${out}`);
  assert.ok(out.includes('200'), `expected the HTTP status: ${out}`);
});

await check('L13 formatStepResultOutput: secrets found lists file:line, never the secret preview', () => {
  const out = formatStepResultOutput('detect_secrets', {
    safe: false,
    detectedCount: 2,
    detected: [
      { file: 'src/a.ts', line: 12, preview: 'apiKey: "SECRET-VALUE-1234567890"' },
      { file: 'src/b.ts', line: 3, preview: 'token = "SECRET-VALUE-0987654321"' },
    ],
  }, true);
  assert.ok(out, 'expected step output for a secrets hit');
  assert.ok(out.includes('2 hardcoded secret'), `must name the count: ${out}`);
  assert.ok(out.includes('src/a.ts:12'), `must name file:line: ${out}`);
  assert.ok(out.includes('src/b.ts:3'), `must name file:line: ${out}`);
  assert.ok(!out.includes('SECRET-VALUE'), 'must never print the secret preview text');
});

await check('L13 formatStepResultOutput: clean scan says so', () => {
  const out = formatStepResultOutput('detect_secrets', { safe: true, detectedCount: 0, detected: [] }, false);
  assert.ok(out && out.includes('No hardcoded secrets found'), `expected a clean-scan line: ${out}`);
});

// ---------------------------------------------------------------------------
// L4: resolveEditFile never falls back to the workspace root
// ---------------------------------------------------------------------------
await check('L4 resolveEditFile: file only at the workspace root resolves into the project, not the root', () => {
  const sessionDir = path.join(tmpDir, 'projects', 'sess1');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'index.html'), '<html><head><title>Old</title></head></html>', 'utf-8');
  fs.writeFileSync(path.join(tmpDir, 'README.md'), '# site readme', 'utf-8');
  const resolved = resolveEditFile('README.md', 'projects/sess1');
  assert.ok(resolved, 'expected a path back');
  assert.ok(resolved.endsWith(path.join('projects', 'sess1', 'README.md')), `must resolve inside the project, got ${resolved}`);
  assert.ok(!resolved.endsWith(path.join(tmpDir, 'README.md')) || resolved.includes('sess1'), `must not be the workspace-root file: ${resolved}`);
});

await check('L4 resolveEditFile: project file and default index stay project-scoped', () => {
  assert.ok(resolveEditFile('index.html', 'projects/sess1')?.endsWith(path.join('projects', 'sess1', 'index.html')));
  assert.ok(resolveEditFile(undefined, 'projects/sess1')?.endsWith(path.join('projects', 'sess1', 'index.html')));
});

await check('L4 resolveEditFile: escaping path is refused', () => {
  // M4 (audit slice 20): confinement is to the PROJECT dir, not the
  // workspace root — any `..` that leaves projects/sess1 is refused,
  // even when the resolved path would still sit inside the workspace.
  assert.strictEqual(resolveEditFile('../escape.txt', 'projects/sess1'), null);
  assert.strictEqual(resolveEditFile('../../etc/passwd', 'projects/sess1'), null);
  assert.strictEqual(resolveEditFile('../../../etc/passwd', 'projects/sess1'), null);
  assert.strictEqual(resolveEditFile('../../../../etc/passwd', 'projects/sess1'), null);
});

// ---------------------------------------------------------------------------
// L5: fileFingerprint validates against the session file, not the repo root
// ---------------------------------------------------------------------------
await check('L5 cache: changing only the repo-root twin keeps the session entry valid', async () => {
  const sessionDir = path.join(tmpDir, 'projects', 'sess1');
  const rootFile = path.join(tmpDir, 'index.html');
  const sessionFile = path.join(sessionDir, 'index.html');
  fs.writeFileSync(rootFile, '<html>ROOT v1</html>', 'utf-8');
  fs.writeFileSync(sessionFile, '<html>SESSION v1</html>', 'utf-8');
  bumpMtime(rootFile, 1_700_000_000_000);
  bumpMtime(sessionFile, 1_700_000_100_000);
  const args = { AbsolutePath: 'index.html' };
  await setCachedToolResult('view_file', args, 'cached-session-read', 'owner-l5', 'sess1');
  const hit1 = await getCachedToolResult('view_file', args, 'owner-l5', 'sess1');
  assert.strictEqual(hit1.hit, true, 'fresh session entry must hit');
  assert.strictEqual(hit1.result, 'cached-session-read');
  // Change ONLY the repo-root twin: the fingerprint is the session file,
  // so the entry must still validate.
  fs.writeFileSync(rootFile, '<html>ROOT v2 — changed</html>', 'utf-8');
  bumpMtime(rootFile, 1_700_000_200_000);
  const hit2 = await getCachedToolResult('view_file', args, 'owner-l5', 'sess1');
  assert.strictEqual(hit2.hit, true, 'repo-root change must not invalidate the session entry');
});

await check('L5 cache: changing the session file invalidates the entry', async () => {
  const sessionDir = path.join(tmpDir, 'projects', 'sess1');
  const sessionFile = path.join(sessionDir, 'index.html');
  const args = { AbsolutePath: 'index.html' };
  const before = await getCachedToolResult('view_file', args, 'owner-l5', 'sess1');
  assert.strictEqual(before.hit, true, 'entry from the previous check must still be cached');
  fs.writeFileSync(sessionFile, '<html>SESSION v2 — changed</html>', 'utf-8');
  bumpMtime(sessionFile, 1_700_000_300_000);
  const after = await getCachedToolResult('view_file', args, 'owner-l5', 'sess1');
  assert.strictEqual(after.hit, false, 'session-file change must invalidate the entry');
});

await check('L5 cache: bare projects/<file> re-roots into the session too', async () => {
  const sessionDir = path.join(tmpDir, 'projects', 'sess2');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'projects', 'shared.html'), '<html>SHARED</html>', 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'shared.html'), '<html>SESSION2</html>', 'utf-8');
  bumpMtime(path.join(tmpDir, 'projects', 'shared.html'), 1_700_000_000_000);
  bumpMtime(path.join(sessionDir, 'shared.html'), 1_700_000_100_000);
  const args = { AbsolutePath: 'projects/shared.html' };
  await setCachedToolResult('view_file', args, 'cached-s2', 'owner-l5', 'sess2');
  const hit = await getCachedToolResult('view_file', args, 'owner-l5', 'sess2');
  assert.strictEqual(hit.hit, true, 'session entry must hit');
  // Change only the shared-dir twin — must not invalidate.
  fs.writeFileSync(path.join(tmpDir, 'projects', 'shared.html'), '<html>SHARED v2</html>', 'utf-8');
  bumpMtime(path.join(tmpDir, 'projects', 'shared.html'), 1_700_000_200_000);
  const hit2 = await getCachedToolResult('view_file', args, 'owner-l5', 'sess2');
  assert.strictEqual(hit2.hit, true, 'shared-dir twin change must not invalidate the session entry');
});

// ---------------------------------------------------------------------------
// L6: axe re-scan fingerprint
// ---------------------------------------------------------------------------
await check('L6 axeScanFingerprint: stable when nothing changes, moves when a file changes', () => {
  const sessionDir = path.join(tmpDir, 'projects', 'ax1');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'index.html'), '<html>a</html>', 'utf-8');
  const fp1 = axeScanFingerprint('ax1');
  const fp2 = axeScanFingerprint('ax1');
  assert.ok(fp1, 'expected a fingerprint for the session');
  assert.strictEqual(fp1, fp2, 'unchanged files must give the same fingerprint');
  fs.writeFileSync(path.join(sessionDir, 'index.html'), '<html>b — changed</html>', 'utf-8');
  bumpMtime(path.join(sessionDir, 'index.html'), 1_700_000_400_000);
  const fp3 = axeScanFingerprint('ax1');
  assert.notStrictEqual(fp3, fp1, 'changed file must move the fingerprint');
  assert.strictEqual(axeScanFingerprint(), null, 'no session must give null');
});

// ---------------------------------------------------------------------------
// L2/L3: no-session fallbacks never read the shared 'projects/' dir
// ---------------------------------------------------------------------------
await check('L3 sessionHasPriorBuild: no session is no prior build, even with a shared projects/index.html', async () => {
  const otherDir = path.join(tmpDir, 'projects', 'other');
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'index.html'), '<html><head><title>OTHER SESSION SITE</title></head><body>other</body></html>', 'utf-8');
  fs.writeFileSync(path.join(tmpDir, 'projects', 'index.html'), '<html><head><title>SHARED LEGACY SITE</title></head><body>shared</body></html>', 'utf-8');
  assert.strictEqual(await sessionHasPriorBuild(undefined), false, 'no session must not borrow the shared index.html');
  assert.strictEqual(await sessionHasPriorBuild('other'), true, 'a real session with its own index.html still reports a prior build');
  assert.strictEqual(await sessionHasPriorBuild('no-such-session'), false, 'a session with no build still reports none');
});

await check('L3 collectSessionWorkspaceNotes: no session notes the shared LEGACY file, a real session gets its own', async () => {
  // The no-session path is intentional legacy (pinned by
  // test-fresh-session-isolation.ts): a no-session build lives in the
  // shared projects/index.html, so the note names that file — it is the
  // legacy global file itself, not another session's site.
  const notes = await collectSessionWorkspaceNotes(undefined, tmpDir);
  assert.strictEqual(notes.length, 1, `no session must note the shared legacy file, got: ${JSON.stringify(notes)}`);
  assert.ok(notes[0].includes('projects/index.html'), `note must name the shared legacy file, got: ${JSON.stringify(notes)}`);
  assert.ok(notes[0].includes('SHARED LEGACY'), `note must describe the shared legacy file: ${JSON.stringify(notes)}`);
  const otherNotes = await collectSessionWorkspaceNotes('other', tmpDir);
  assert.ok(otherNotes.length === 1 && otherNotes[0].includes('projects/other/index.html'), `real session must get its own note, got: ${JSON.stringify(otherNotes)}`);
  assert.ok(!otherNotes[0].includes('SHARED LEGACY'), 'the note must not describe the shared file');
});

await check('L3 buildReviewBrief: no session lists no files and reads no other session site', async () => {
  const brief = await buildReviewBrief(undefined, 'build me a shop');
  assert.ok(brief.includes('User request: build me a shop'), `brief must keep the request: ${brief}`);
  assert.ok(brief.includes('No session project'), `brief must say there is no session project: ${brief}`);
  assert.ok(!brief.includes('OTHER SESSION SITE'), 'brief must not read another session index.html');
  assert.ok(!brief.includes('SHARED LEGACY SITE'), 'brief must not read the shared projects/index.html');
  const otherBrief = await buildReviewBrief('other', 'build me a shop');
  assert.ok(otherBrief.includes('Built files in projects/other'), `real session brief must list its own dir: ${otherBrief}`);
  assert.ok(otherBrief.includes('OTHER SESSION SITE'), 'real session brief must read its own index.html');
});

await check('L2 shellWrittenChars: no session counts 0 even with a same-named repo-root file', () => {
  const rootFile = path.join(tmpDir, 'l2root.html');
  const rootContent = '<html>ROOT TWIN — not the project</html>';
  fs.writeFileSync(rootFile, rootContent, 'utf-8');
  assert.strictEqual(
    shellWrittenChars('run_command', { changedFiles: ['l2root.html'] }, undefined),
    0,
    'no session must never stat the repo-root twin',
  );
  const sessDir = path.join(tmpDir, 'projects', 'l2sess');
  fs.mkdirSync(sessDir, { recursive: true });
  const sessContent = '<html>SESSION FILE</html>';
  fs.writeFileSync(path.join(sessDir, 'l2root.html'), sessContent, 'utf-8');
  assert.strictEqual(
    shellWrittenChars('run_command', { changedFiles: ['l2root.html'] }, 'l2sess'),
    sessContent.length,
    'a real session still sizes its own files',
  );
  assert.strictEqual(shellWrittenChars('view_file', { changedFiles: ['l2root.html'] }, 'l2sess'), 0, 'non-shell tool still counts 0');
});

// ---------------------------------------------------------------------------
// M8/R2-P3-S12-C1: aislop gate disabled (session config execution) — always clean skip
// ---------------------------------------------------------------------------
await check('R2-P3-S12-C1 runAislopGate: static project skips (gate disabled)', async () => {
  const dir = path.join(tmpDir, 'static-only');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), '<html>static</html>', 'utf-8');
  const res = await runAislopGate(dir, { binPath: '/nonexistent/aislop-bin' });
  assert.strictEqual(res.ran, false);
  assert.strictEqual(res.skipped, true);
  assert.ok(res.skippedReason?.includes('R2-P3-S12-C1'), `disabled reason must fire, got: ${res.skippedReason}`);
});

await check('R2-P3-S12-C1 runAislopGate: a JS file still skips (gate disabled, no spawn)', async () => {
  const dir = path.join(tmpDir, 'with-js');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);', 'utf-8');
  const res = await runAislopGate(dir, { binPath: '/nonexistent/aislop-bin' });
  assert.strictEqual(res.ran, false);
  assert.strictEqual(res.skipped, true);
  assert.ok(res.skippedReason?.includes('R2-P3-S12-C1'), `disabled reason must fire, got: ${res.skippedReason}`);
});

await check('R2-P3-S12-C1 runAislopGate: package.json alone still skips (gate disabled)', async () => {
  const dir = path.join(tmpDir, 'with-pkg');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x"}', 'utf-8');
  fs.writeFileSync(path.join(dir, 'index.html'), '<html>static</html>', 'utf-8');
  const res = await runAislopGate(dir, { binPath: '/nonexistent/aislop-bin' });
  assert.ok(res.skippedReason?.includes('R2-P3-S12-C1'), `disabled reason must fire, got: ${res.skippedReason}`);
});

await check('M8 hasScoreableJsTsFiles: static dir false, JS/TS dir true', async () => {
  assert.strictEqual(await hasScoreableJsTsFiles(path.join(tmpDir, 'static-only')), false);
  assert.strictEqual(await hasScoreableJsTsFiles(path.join(tmpDir, 'with-js')), true);
});

// ---------------------------------------------------------------------------
// L14: splitPlanIntoParts dedupe (structured path) + merge label counts
// ---------------------------------------------------------------------------
await check('L14 splitPlanIntoParts: a file listed in two parts survives only in the first', () => {
  const plan = [
    'PARTS:',
    '1. Home page — files: index.html, shop.js',
    '2. Shop page — files: index.html, products.html',
    '',
  ].join('\n');
  const parts = splitPlanIntoParts(plan, 4, 'sess1');
  assert.ok(parts, 'expected parts');
  assert.ok(parts[0].files.includes('index.html'), 'first part must keep index.html');
  assert.ok(!parts[1].files.includes('index.html'), 'second part must not repeat index.html');
  assert.ok(parts[1].files.includes('products.html'), 'second part must keep its own file');
});

await check('L14 splitPlanIntoParts: mixed spellings of one file dedupe too', () => {
  const plan = [
    'PARTS:',
    '1. Home page — files: index.html',
    '2. Shop page — files: projects/sess1/index.html, products.html',
    '',
  ].join('\n');
  const parts = splitPlanIntoParts(plan, 4, 'sess1');
  assert.ok(parts, 'expected parts');
  assert.ok(!parts[1].files.includes('projects/sess1/index.html'), 'second part must not repeat the same target');
});

// --- runParallelCoders helpers (M16 + L14 merge label) ---------------------
type AgentStep = { id: string; kind: string; label: string; detail?: string; status: string };
const fakeKey = (id: string) => ({
  id,
  provider: 'gemini' as const,
  name: `Fake ${id}`,
  key: `fake-key-value-${id}`,
  source: 'env' as const,
  cooldownUntil: 0,
  uses: 0,
});
const fileBlock = (file: string, body: string): string => `--- FILE: ${file} ---\n${body}\n--- END FILE ---\n`;

await check('M16 cancelled parallel build: post-settled cancel closes every launch step as error', async () => {
  const steps: AgentStep[] = [];
  let cancelled = false;
  const res = await runParallelCoders({
    task: 'build a shop',
    architecture: 'two pages',
    parts: [
      { title: 'Part 1: index.html', files: ['index.html'] },
      { title: 'Part 2: shop.js', files: ['shop.js'] },
    ],
    keys: [fakeKey('m16a-1'), fakeKey('m16a-2')],
    sessionId: 'm16a',
    execCtx: {
      sessionId: 'm16a',
      pairingId: null,
      onAgentStep: (s) => { steps.push(s as AgentStep); },
    },
    coderFn: async () => {
      cancelled = true;
      return { text: 'unused — cancelled before merge', model: 'test-model' };
    },
    isCancelled: () => cancelled,
  });
  assert.strictEqual(res.cancelled, true, 'result must record cancelled');
  assert.ok(cancelled, 'coder must have run before the cancel check');
  const launchIds = steps.filter((s) => s.status === 'running').map((s) => s.id);
  assert.strictEqual(launchIds.length, 2, `expected 2 launch steps, got ${steps.length} events`);
  for (const id of launchIds) {
    const last = [...steps].reverse().find((s) => s.id === id);
    assert.ok(last, `expected events for step ${id}`);
    assert.strictEqual(last.status, 'error', `cancelled step ${id} must end error, got ${last.status} (${last.label})`);
    assert.ok(last.label.includes('cancelled'), `cancelled step must say cancelled: ${last.label}`);
  }
});

await check('M16 cancelled parallel build: retry-cancelled closes the retrying steps as error', async () => {
  const steps: AgentStep[] = [];
  let coderCalls = 0;
  let cancelled = false;
  // Flip cancellation only once a retry coder actually launches:
  // counting isCancelled probes is brittle (wave acquisition, lease
  // refresh and the abort watch all probe it, in load-dependent
  // order), which could cancel before the retry gate and emit no
  // retrying steps at all. The first two coder calls are pass 1;
  // any later call is a retry, whose running step is already out.
  const isCancelled = (): boolean => cancelled;
  const res = await runParallelCoders({
    task: 'build a shop',
    architecture: 'two pages',
    parts: [
      { title: 'Part 1: index.html', files: ['index.html'] },
      { title: 'Part 2: shop.js', files: ['shop.js'] },
    ],
    keys: [fakeKey('m16b-1'), fakeKey('m16b-2')],
    spareKeys: [fakeKey('m16b-1'), fakeKey('m16b-2')],
    sessionId: 'm16b',
    execCtx: {
      sessionId: 'm16b',
      pairingId: null,
      onAgentStep: (s) => { steps.push(s as AgentStep); },
    },
    // No file blocks: both parts write nothing, so the retry runs.
    coderFn: async () => {
      coderCalls++;
      if (coderCalls > 2) cancelled = true;
      return { text: 'no files here', model: 'test-model' };
    },
    // Both retries in one wave regardless of host heap pressure.
    memoryCapFn: () => 2,
    isCancelled,
  });
  assert.strictEqual(res.cancelled, true, 'result records cancelled on the retry path');
  assert.ok(res.parts.every((p) => p.status === 'failed' || p.status === 'skipped'), 'both parts must be failed/skipped');
  const retryingIds = steps.filter((s) => s.label.includes('retrying')).map((s) => s.id);
  assert.strictEqual(retryingIds.length, 2, `expected 2 retrying steps, got ${retryingIds.length}`);
  for (const id of retryingIds) {
    const last = [...steps].reverse().find((s) => s.id === id);
    assert.ok(last, `expected events for step ${id}`);
    assert.strictEqual(last.status, 'error', `cancelled retry step ${id} must end error, got ${last.status} (${last.label})`);
    assert.ok(last.label.includes('cancelled'), `cancelled retry step must say cancelled: ${last.label}`);
  }
});

await check('L14 merge label: a file written by part 1 is not credited to part 2', async () => {
  const sessionId = 'l14sess';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const steps: AgentStep[] = [];
  const res = await runParallelCoders({
    task: 'build a shop',
    architecture: 'two pages',
    parts: [
      { title: 'Part 1: index.html, shop.js', files: ['index.html', 'shop.js'] },
      // Overlapping part (bypasses splitPlanIntoParts dedupe): part 2
      // also lists index.html, which part 1 already wrote.
      { title: 'Part 2: index.html, products.html', files: ['index.html', 'products.html'] },
    ],
    keys: [fakeKey('l14-1'), fakeKey('l14-2')],
    sessionId,
    execCtx: {
      sessionId,
      pairingId: null,
      onAgentStep: (s) => { steps.push(s as AgentStep); },
    },
    coderFn: async (opts) => {
      const text = opts.user.includes('products.html')
        ? fileBlock('index.html', '<html>again</html>') + fileBlock('products.html', '<html>products</html>')
        : fileBlock('index.html', '<html>home</html>') + fileBlock('shop.js', 'console.log("shop");');
      return { text, model: 'test-model' };
    },
  });
  assert.strictEqual(res.cancelled, false);
  assert.ok(fs.existsSync(path.join(sessionDir, 'index.html')), 'index.html must be written once');
  assert.ok(fs.existsSync(path.join(sessionDir, 'products.html')), 'products.html must be written');
  const doneLabels = steps.filter((s) => s.status === 'done').map((s) => s.label);
  const part2 = doneLabels.find((l) => l.startsWith('Parallel coder 2/2'));
  assert.ok(part2, `expected a done label for coder 2, got: ${doneLabels.join(' | ')}`);
  assert.ok(part2.includes('wrote 1/2 file(s)'), `part 2 must credit only the file it wrote, got: ${part2}`);
});

// ---------------------------------------------------------------------------
// H1 (integration): verify_live_preview ok:false through
// executeToolWithLiveEvents — the step-status wiring itself, not just
// the pure helpers. The target is refused before any fetch
// (loopback URL outside /projects/), so the check is hermetic.
// M15: "Selected key" → "Connected" / "(failed)" step upgrade.
// ---------------------------------------------------------------------------
type StepEventStep = { id: string; label: string; status: string; isError?: boolean };
function stepEvents(events: unknown[]): StepEventStep[] {
  const out: StepEventStep[] = [];
  for (const e of events) {
    if (typeof e !== 'object' || e === null) continue;
    const rec = e as { type?: unknown; step?: unknown };
    if (rec.type !== 'action_step' || typeof rec.step !== 'object' || rec.step === null) continue;
    const step = rec.step as { id?: unknown; label?: unknown; status?: unknown; isError?: unknown };
    if (typeof step.id !== 'string' || typeof step.label !== 'string' || typeof step.status !== 'string') continue;
    out.push({ id: step.id, label: step.label, status: step.status, isError: step.isError === true });
  }
  return out;
}

await check('H1 executeToolWithLiveEvents: verify_live_preview ok:false emits an error step, not a green check', async () => {
  const sessionId = 'h1sess';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'index.html'), '<html><head><title>H1</title></head><body>hi</body></html>', 'utf-8');
  const events: unknown[] = [];
  const sendEvent = (e: unknown): void => { events.push(e); };
  const result = await executeToolWithLiveEvents(
    'verify_live_preview',
    { targetUrl: 'http://127.0.0.1:1/nope' },
    sendEvent,
    { sessionId },
  );
  assert.strictEqual(result.ok, false, `expected ok:false, got ${JSON.stringify(result)}`);
  assert.ok(typeof result.error === 'string' && result.error.includes('outside it'), `expected the target refusal as the error, got ${JSON.stringify(result)}`);
  const steps = stepEvents(events).filter((s) => s.label.startsWith('Verified live preview'));
  assert.ok(steps.length >= 2, `expected a running step plus a completion step, got ${String(steps.length)}`);
  assert.strictEqual(steps[0].status, 'running', 'the step must start running');
  const last = steps[steps.length - 1];
  assert.strictEqual(last.status, 'error', `completion step must be error, got ${last.status} (${last.label})`);
  assert.ok(last.label.includes('(failed)'), `completion label must say (failed): ${last.label}`);
  assert.strictEqual(last.isError, true, 'completion step must carry isError');
  assert.strictEqual(last.id, steps[0].id, 'the completion must update the same step id');
});

await check('M15 emitActionStep: a step updated by id to error keeps the id and reports error', () => {
  const events: unknown[] = [];
  const sendEvent = (e: unknown): void => { events.push(e); };
  const id = emitActionStep(sendEvent, 'command', 'Selected key test-key (test-model)', 'GEMINI • test-model', { status: 'running' });
  emitActionStep(sendEvent, 'command', 'Selected key test-key (test-model) (failed)', 'auth failed', { id, status: 'error', isError: true });
  const steps = stepEvents(events);
  assert.strictEqual(steps.length, 2, `expected 2 step events, got ${String(steps.length)}`);
  assert.strictEqual(steps[0].status, 'running');
  assert.strictEqual(steps[1].id, id, 'the error update must reuse the running step id');
  assert.strictEqual(steps[1].status, 'error');
  assert.strictEqual(steps[1].isError, true);
  assert.ok(steps[1].label.includes('(failed)'));
});

await check('M15 key step: "Selected key" runs first, "Connected" only after recordKeySuccess, failure marks error', () => {
  // The key-step sequence lives inside handleOrchestratedChat and is
  // not factorable without refactoring the turn loop, so the ordering
  // assertion over the source is the regression net for it.
  const src = fs.readFileSync(path.join(repoRoot, 'server/agent/apiOrchestrator.ts'), 'utf-8');
  const runningIdx = src.indexOf('`Selected key ${key.name} (${activeModel})`');
  assert.ok(runningIdx > 0, 'expected a "Selected key" emission');
  const runningWindow = src.slice(runningIdx, runningIdx + 400);
  assert.ok(runningWindow.includes("status: 'running'"), `key step must start running: ${runningWindow}`);
  // (Merged onto main: the success call carries the reservation
  // flag — { alreadyReserved: true } — so match the call by its
  // prefix, not by the closing paren.)
  const firstSuccessIdx = src.indexOf('await recordKeySuccess(key.id, key.provider, key.apiKey');
  assert.ok(firstSuccessIdx > runningIdx, 'recordKeySuccess must come after the running "Selected key" step');
  const connectedIdx = src.indexOf('`Connected ${key.name} (');
  assert.ok(connectedIdx > firstSuccessIdx, '"Connected" must be emitted only after recordKeySuccess');
  const guardIdx = src.indexOf('if (!keyConnected) {');
  assert.ok(guardIdx > connectedIdx, 'expected the !keyConnected failure guard after the success branches');
  const failedIdx = src.indexOf('`Selected key ${key.name} (${activeModel}) (failed)`', guardIdx);
  assert.ok(failedIdx > guardIdx && failedIdx - guardIdx < 600, 'failure path must emit the "(failed)" step under the !keyConnected guard');
  const failedWindow = src.slice(failedIdx, failedIdx + 300);
  assert.ok(failedWindow.includes("status: 'error'"), `failed key step must be error status: ${failedWindow}`);
  assert.ok(failedWindow.includes('isError: true'), 'failed key step must carry isError');
});

// ---------------------------------------------------------------------------
process.chdir(repoRoot);
if (failures.length > 0) {
  console.error(`similar-bugs-orchestrator: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`similar-bugs-orchestrator: all ${String(checks)} checks passed.`);
