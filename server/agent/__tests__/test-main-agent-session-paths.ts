/**
 * Main-agent session paths (2026-12-02): the mergePart fix (12ec374)
 * covers the PARALLEL coders only — it prefixes their files to
 * projects/<sessionId>/ before write_to_file. The MAIN agent's own writes
 * still used bare plan paths (src/...) and hit the same S18 ownership
 * guard, because:
 *  (a) the fallback nudge (parallelBuildFailureNudge) named the BARE
 *      failed file names, and
 *  (b) the deployer prompt only told the model to put .html under
 *      projects/<session>/, never the React/TS/CSS files.
 * Covers: sessionFileTarget (the single prefix rule, shared with
 * mergePart), the fallback nudge, the omo_coordinate progress note, and
 * the deployer prompt's non-HTML session-path instruction.
 *
 * Repo style: standalone `npx tsx server/agent/__tests__/test-main-agent-session-paths.ts`,
 * node:assert. Run from the repo root.
 */
import assert from 'node:assert';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-parallel-coder-failure.ts).
process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.NODE_ENV = 'test';

const { sessionFileTarget } = await import('../parallelBuild.js');
const { parallelBuildFailureNudge, parallelBuildProgressNote } = await import('../apiOrchestrator.js');
const { getNexusSystemInstruction } = await import('../websiteDeployer.ts');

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

const FAILURE = {
  failedFiles: ['src/components/Navbar.tsx', 'src/index.css', 'projects/sess-abc/index.html'],
  parts: [
    { title: 'Nav + CSS', reason: 'empty response', rawPreview: '' },
    { title: 'Index', reason: 'write denied: Access denied', rawPreview: '' },
  ],
};

// --- (a) sessionFileTarget: the single prefix rule -------------------------
await check('sessionFileTarget: bare src path gets projects/<session>/ prefix', () => {
  assert.strictEqual(sessionFileTarget('src/components/Navbar.tsx', 'sess-abc'), 'projects/sess-abc/src/components/Navbar.tsx');
  assert.strictEqual(sessionFileTarget('src/index.css', 'sess-abc'), 'projects/sess-abc/src/index.css');
  assert.strictEqual(sessionFileTarget('src/App.tsx', 'sess-abc'), 'projects/sess-abc/src/App.tsx');
});

await check('sessionFileTarget: paths already under projects/ are left as-is (no doubling)', () => {
  assert.strictEqual(sessionFileTarget('projects/sess-abc/index.html', 'sess-abc'), 'projects/sess-abc/index.html');
  assert.strictEqual(sessionFileTarget('projects/other/index.html', 'sess-abc'), 'projects/other/index.html');
});

await check('sessionFileTarget: no session id falls back to projects/<file> (mergePart parity)', () => {
  assert.strictEqual(sessionFileTarget('src/index.css', undefined), 'projects/src/index.css');
  assert.strictEqual(sessionFileTarget('src/index.css', null), 'projects/src/index.css');
  assert.strictEqual(sessionFileTarget('src/index.css', ''), 'projects/src/index.css');
});

await check('sessionFileTarget: session id is sanitized like mergePart', () => {
  assert.match(sessionFileTarget('src/index.css', 'sess:abc/def'), /^projects\/sess_abc_def-[0-9a-f]{12}\/src\/index\.css$/, 'stem sanitized + hash suffix (f1)');
});

// --- (b) fallback nudge: prefixed paths, never bare ------------------------
await check('nudge: names the session-prefixed paths, never the bare names', () => {
  const nudge = parallelBuildFailureNudge({ sessionId: 'sess-abc', parallelBuildFailure: FAILURE }, false);
  assert.ok(nudge);
  assert.ok(nudge.includes('projects/sess-abc/src/components/Navbar.tsx'), `nudge must name the prefixed Navbar path, got: ${nudge}`);
  assert.ok(nudge.includes('projects/sess-abc/src/index.css'), `nudge must name the prefixed CSS path, got: ${nudge}`);
  assert.ok(nudge.includes('projects/sess-abc/index.html'), 'nudge must keep the already-prefixed index path');
  assert.ok(!nudge.includes('projects/sess-abc/projects/'), 'nudge must not double-prefix');
  assert.ok(!nudge.includes('— src/'), 'nudge must not list a bare src/... path as the write target');
  assert.ok(nudge.includes('write_to_file'), 'nudge must still name write_to_file');
});

await check('nudge: without a session id it still prefixes under projects/', () => {
  const nudge = parallelBuildFailureNudge({ parallelBuildFailure: FAILURE }, false);
  assert.ok(nudge);
  assert.ok(nudge.includes('projects/src/components/Navbar.tsx'), `nudge must fall back to projects/<file>, got: ${nudge}`);
  assert.ok(!nudge.includes('— src/'), 'nudge must not list a bare src/... path as the write target');
});

await check('nudge: null when files were written or no parallel build failed', () => {
  assert.strictEqual(parallelBuildFailureNudge({ sessionId: 'sess-abc', parallelBuildFailure: FAILURE }, true), null);
  assert.strictEqual(parallelBuildFailureNudge({ sessionId: 'sess-abc' }, false), null);
});

// --- (c) omo_coordinate progress note: prefixed lists ----------------------
await check('progress note: total failure names the prefixed paths', () => {
  const note = parallelBuildProgressNote(
    { writtenFiles: [], failedFiles: ['src/components/Navbar.tsx', 'src/index.css'], parts: [{ title: 'Nav + CSS', failureReason: 'empty response' }] },
    'sess-abc',
  );
  assert.ok(note.includes('projects/sess-abc/src/components/Navbar.tsx'), `note must name the prefixed path, got: ${note}`);
  assert.ok(note.includes('projects/sess-abc/src/index.css'), `note must name the prefixed CSS path, got: ${note}`);
  assert.ok(note.includes('exact session paths'), 'note must say these are the exact session paths');
  assert.ok(!note.includes('as planned (src/'), 'note must not hand the model bare planned paths');
});

await check('progress note: partial success lists written (prefixed) + still-to-do (prefixed)', () => {
  const note = parallelBuildProgressNote(
    { writtenFiles: ['src/components/Navbar.tsx'], failedFiles: ['src/index.css'], parts: [{ title: 'Nav', failureReason: '' }] },
    'sess-abc',
  );
  assert.ok(note.includes('do NOT rewrite them: projects/sess-abc/src/components/Navbar.tsx'), `note must list the written file prefixed, got: ${note}`);
  assert.ok(note.includes('Still to do — write them yourself at these exact session paths: projects/sess-abc/src/index.css'), `note must list the remaining file prefixed, got: ${note}`);
});

await check('progress note: no failures left means verify, no still-to-do', () => {
  const note = parallelBuildProgressNote(
    { writtenFiles: ['src/components/Navbar.tsx'], failedFiles: [], parts: [{ title: 'Nav', failureReason: '' }] },
    'sess-abc',
  );
  assert.ok(note.includes('Verify the build'), `note must fall through to verify, got: ${note}`);
  assert.ok(!note.includes('Still to do'), 'note must not list still-to-do with no failed files');
});

// --- (d) deployer prompt: non-HTML session files under projects/<session>/ -
await check('deployer prompt: non-HTML project files must go under projects/<session>/', () => {
  const instruction = getNexusSystemInstruction('general');
  assert.ok(instruction.includes('NEVER write a project file as a bare repo path'), 'prompt must forbid bare repo paths for project files');
  assert.ok(instruction.includes('projects/<session>/src/components/Navbar.tsx'), 'prompt must show a prefixed React example path');
  assert.ok(instruction.includes('projects/<session>/src/index.css'), 'prompt must show a prefixed CSS example path');
});

if (failures.length > 0) {
  console.error(`main-agent-session-paths: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`main-agent-session-paths: all ${String(checks)} checks passed`);
