// Similar-bugs audit fixes — route-confinement cluster (H5/H6/M1/M2/M3/
// M4/M5/L1, 2026-12-05).
//
// The cross-cutting root cause was the isToolPathReadableByOwner fallback
// (`return true` for any non-data/, non-projects/ path), which let any
// paired browser read the site's own source through file-read, glob,
// grep, analyze-project and debug-analyze, and the mirrored
// isGitPathVisibleToOwner fallback, which leaked repo-source diff/status.
//
// Run: npx tsx server/agent/__tests__/test-similar-bugs-routes.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: all state lives in a temp cwd's data/ dir
// (chdir BEFORE importing — the agent modules resolve data paths at
// load), keys are fake values, Firestore is absent.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PAIRING_A = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);

process.env.SERVER_AUTH_TOKEN = 'test-server-auth-token-for-similar-bugs';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = '';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-similar-bugs-'));
process.chdir(TMP_DIR);

// Claim the sessions FIRST — like production, where the chat route
// claims a session on first use before any file exists for it. (A
// claim after the files exist is a no-op by design: sessions with
// stored data but no record belong to the legacy owner.)
const { claimSession, setSessionOwnersFileForTests } = await import('../sessionOwnership.ts');
setSessionOwnersFileForTests(path.join(TMP_DIR, 'data', 'session-owners.json'));
claimSession('session_a', PAIRING_A);
claimSession('session_b', PAIRING_B);

await fs.mkdir(path.join(TMP_DIR, 'data', 'chats'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_a'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_b'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_legacy'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', 'index.html'), '<html><body>session_a</body></html>', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_b', 'index.html'), '<html><body>session_b</body></html>', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_legacy', 'index.html'), '<html><body>session_legacy</body></html>', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', 'chats', 'session_legacy.json'), JSON.stringify({ id: 'session_legacy' }), 'utf-8');

const { isToolPathReadableByOwner, sessionProjectDir } = await import('../../../server.ts');
const { isGitPathVisibleToOwner, filterGitStatusForOwner, filterGitDiffForOwner, isOwnerKey } =
  await import('../sessionOwnership.ts');
const { registerPairing } = await import('../pairingRegistry.ts');
// Pairing A pairs first, so it claims ownership (first-pair-wins) —
// the same setup as test-r1-filetools-isolation.ts.
registerPairing(PAIRING_A);

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

// ---------------------------------------------------------------------------
// H5 — the read-ownership fallback: repo source is owner-only now.
// ---------------------------------------------------------------------------
await check('H5 non-owner pairing cannot read repo source', () => {
  for (const p of ['server.ts', 'src/App.tsx', 'src/components/ArtifactsExplorer.tsx', 'docs/guide.md', 'package.json']) {
    assert.strictEqual(isToolPathReadableByOwner(p, PAIRING_B), false, `${p} must be denied to a non-owner pairing`);
  }
});
await check('H5 owner pairing + legacy can still read repo source', () => {
  assert.strictEqual(isOwnerKey(PAIRING_A), true, 'pairing A must be an owner pairing in this setup');
  for (const p of ['server.ts', 'src/App.tsx']) {
    assert.strictEqual(isToolPathReadableByOwner(p, PAIRING_A), true, `${p} must stay readable to the owner pairing`);
    assert.strictEqual(isToolPathReadableByOwner(p, 'legacy'), true, `${p} must stay readable to legacy`);
  }
});
await check('H5/H6 non-owner still reads its own project, never a foreign one', () => {
  assert.strictEqual(isToolPathReadableByOwner('projects/session_b/index.html', PAIRING_B), true);
  assert.strictEqual(isToolPathReadableByOwner('projects/session_a/index.html', PAIRING_B), false);
  assert.strictEqual(isToolPathReadableByOwner('projects/session_b/index.html', PAIRING_A), false);
  assert.strictEqual(isToolPathReadableByOwner('.', PAIRING_B), false, 'workspace root must be denied to a non-owner pairing');
  assert.strictEqual(isToolPathReadableByOwner('.', PAIRING_A), true, 'workspace root stays readable to the owner pairing');
});

// ---------------------------------------------------------------------------
// M3 — git visibility: repo-source sections are owner-only.
// ---------------------------------------------------------------------------
await check('M3 isGitPathVisibleToOwner denies repo source to non-owners', () => {
  assert.strictEqual(isGitPathVisibleToOwner('src/App.tsx', PAIRING_B), false);
  assert.strictEqual(isGitPathVisibleToOwner('server.ts', PAIRING_B), false);
  assert.strictEqual(isGitPathVisibleToOwner('projects/session_b/index.html', PAIRING_B), true);
  assert.strictEqual(isGitPathVisibleToOwner('projects/session_a/index.html', PAIRING_B), false);
  assert.strictEqual(isGitPathVisibleToOwner('src/App.tsx', PAIRING_A), true);
  assert.strictEqual(isGitPathVisibleToOwner('server.ts', 'legacy'), true);
});
await check('M3 filterGitStatusForOwner drops repo + foreign lines for a non-owner', () => {
  const input = [
    ' M projects/session_a/notes.txt',
    ' M projects/session_b/index.html',
    ' M src/App.tsx',
    '?? projects/session_b/new.txt',
  ].join('\n');
  const out = filterGitStatusForOwner(input, PAIRING_B);
  assert.ok(!out.includes('session_a'), `foreign line leaked: ${out}`);
  assert.ok(!out.includes('src/App.tsx'), `repo-source line leaked: ${out}`);
  assert.ok(out.includes('projects/session_b/index.html'), `own line dropped: ${out}`);
  assert.ok(out.includes('projects/session_b/new.txt'), `own untracked line dropped: ${out}`);
  assert.strictEqual(filterGitStatusForOwner(input, 'legacy'), input, 'legacy owner must see the full status');
  assert.strictEqual(filterGitStatusForOwner(input, PAIRING_A), input, 'owner pairing must see the full status');
});
await check('M3 filterGitDiffForOwner drops repo + foreign sections for a non-owner', () => {
  const input = [
    'diff --git a/projects/session_a/notes.txt b/projects/session_a/notes.txt',
    '+foreign secret line',
    'diff --git a/src/App.tsx b/src/App.tsx',
    '+repo source line',
    'diff --git a/projects/session_b/index.html b/projects/session_b/index.html',
    '+own line',
    'diff --git a/unknown',
    '+mystery line',
  ].join('\n');
  const out = filterGitDiffForOwner(input, PAIRING_B);
  assert.ok(!out.includes('foreign secret line'), `foreign diff leaked: ${out}`);
  assert.ok(!out.includes('repo source line'), `repo-source diff leaked: ${out}`);
  assert.ok(!out.includes('mystery line'), `unparseable section leaked: ${out}`);
  assert.ok(out.includes('own line'), `own diff dropped: ${out}`);
  assert.strictEqual(filterGitDiffForOwner(input, 'legacy'), input, 'legacy owner must see the full diff');
  assert.strictEqual(filterGitDiffForOwner(input, PAIRING_A), input, 'owner pairing must see the full diff');
});

// ---------------------------------------------------------------------------
// M4 — sessionProjectDir stays inside projects/ even for hostile ids.
// ---------------------------------------------------------------------------
await check('M4 sessionProjectDir confines to projects/ and sanitizes ids', () => {
  assert.strictEqual(sessionProjectDir('session_b'), path.resolve(process.cwd(), 'projects', 'session_b'));
  const hostile = sessionProjectDir('../../data');
  assert.ok(hostile.startsWith(path.resolve(process.cwd(), 'projects') + path.sep), `hostile id escaped projects/: ${hostile}`);
});

// ---------------------------------------------------------------------------
// Source-level: the routes carry the confinement (routes cannot be
// exercised without booting the app in this test).
// ---------------------------------------------------------------------------
const testDir = path.dirname(new URL(import.meta.url).pathname);
const serverText = await fs.readFile(path.join(testDir, '..', '..', '..', 'server.ts'), 'utf-8');
const nexusToolsText = await fs.readFile(path.join(testDir, '..', 'nexusTools.ts'), 'utf-8');
const geminiServiceText = await fs.readFile(path.join(testDir, '..', 'geminiService.ts'), 'utf-8');

function routeSlice(marker: string, nextMarker?: string): string {
  const start = serverText.indexOf(marker);
  assert.ok(start >= 0, `route marker not found: ${marker}`);
  const end = nextMarker ? serverText.indexOf(nextMarker, start) : serverText.length;
  return serverText.slice(start, end > start ? end : serverText.length);
}

await check('M5 download route 404s with no project, never zips the repo root', () => {
  const slice = routeSlice("app.get('/api/project/download'", "app.get('/api/projects/:id/download'");
  assert.ok(slice.includes('No project to download'), 'download must 404 with "No project to download" when no session project exists');
  assert.ok(!slice.includes('addFilesToZip(process.cwd()'), 'download must never zip process.cwd()');
  assert.ok(slice.includes('addFilesToZip(projectDir,'), 'download must zip only the session project dir');
  assert.ok(slice.includes('entry.isSymbolicLink()'), 'download walker must still skip symlinks');
});
await check('M1 list-dir root listing is owner-only, session-scoped for non-owners', () => {
  const slice = routeSlice("app.post('/api/tools/list-dir'", "app.post('/api/tools/move-file'");
  assert.ok(slice.includes('pass sessionId to list your project'), 'root list-dir must redirect a non-owner to its session dir');
  assert.ok(slice.includes('only the owner browser may list files outside projects/'), 'repo-source list-dir must be owner-only');
  assert.ok(slice.includes("if (relSlash === 'projects' && !ownerMatches(getSessionOwner(entry.name) ?? 'legacy', listOwner)) return false;"), 'list-dir must keep the projects/ ownership filter');
});
await check('M1 files/list root tree is owner-only, session-scoped for non-owners', () => {
  const slice = routeSlice("app.get('/api/files/list'", "app.get('/api/skills'");
  assert.ok(slice.includes('pass ?sessionId=... to list your project'), 'files/list must refuse a non-owner root listing without a sessionId');
  assert.ok(slice.includes('ownerMatches(getSessionOwner(sessionId)'), 'files/list must keep the ownerMatches projects filter');
});
await check('M4 firebase status/rules are session-scoped, never repo-root', () => {
  const statusSlice = routeSlice("app.get('/api/firebase/status'", "app.get('/api/firebase/connection'");
  assert.ok(!statusSlice.includes("path.resolve(process.cwd(), 'firestore.rules')"), 'firebase status must not read repo-root firestore.rules');
  assert.ok(!statusSlice.includes("path.resolve(process.cwd(), 'src/lib/firebase.ts')"), 'firebase status must not read repo-root src/lib/firebase.ts');
  assert.ok(statusSlice.includes('sessionProjectDir(statusSessionId)'), 'firebase status must resolve paths inside the session project');
  const rulesGetSlice = routeSlice("app.get('/api/firebase/rules'", "app.post('/api/firebase/rules'");
  assert.ok(!rulesGetSlice.includes("path.resolve(process.cwd(), 'firestore.rules')"), 'firebase rules GET must not read repo-root firestore.rules');
  assert.ok(rulesGetSlice.includes('sessionProjectDir(rulesSessionId)'), 'firebase rules GET must read the session project rules');
  const rulesPostSlice = routeSlice("app.post('/api/firebase/rules'", "app.get('/api/github/oauth/config'");
  assert.ok(rulesPostSlice.includes('sessionId is required'), 'firebase rules POST must require a sessionId');
  assert.ok(!rulesPostSlice.includes("path.resolve(process.cwd(), 'firestore.rules')"), 'firebase rules POST must not write repo-root firestore.rules');
  assert.ok(rulesPostSlice.includes('sessionProjectDir(rulesSessionId)'), 'firebase rules POST must write the session project rules');
});
await check('H6 analyze-project scopes to the caller session project when given', () => {
  const slice = routeSlice("app.post('/api/tools/analyze-project'", "app.get('/api/github/status'");
  assert.ok(slice.includes('ensureSessionAccess(requestedSessionId, owner)'), 'analyze-project must ownership-check a requested sessionId');
  // R2-P2 bounded walk replaced getFilesRecursively: the walk is
  // entry-capped, drops symlinks, and starts at the scoped root.
  assert.ok(slice.includes('await walk(analyzeRoot)'), 'analyze-project must walk the scoped root, not process.cwd()');
  assert.ok(slice.includes('ANALYZE_WALK_MAX_ENTRIES'), 'analyze-project walk must stay entry-bounded');
  assert.ok(!slice.includes('getFilesRecursively(process.cwd())'), 'analyze-project must not walk process.cwd() unbounded');
  assert.ok(slice.includes('!isToolPathReadableByOwner(canonicalRel, owner)'), 'analyze-project must keep the ownership filter on the canonical path');
});
await check('M2 debug-analyze guard still confines through the read-ownership rule', () => {
  const slice = routeSlice("app.post('/api/tools/debug-analyze'", "// --- UltraWorkers");
  assert.ok(slice.includes('!isToolPathReadableByOwner(rel, owner)'), 'debug-analyze must 403 files the caller may not read');
});
await check('L1 generated-image filenames are unguessable random UUIDs', () => {
  // Extension is format-derived now (image-<uuid>.<ext>), still UUID-named.
  // Pass1 A05-M8: naming moved to the shared generatedImages helper.
  assert.ok(nexusToolsText.includes('saveGeneratedImage'), 'nexusTools must save generated images via the shared helper');
  assert.ok(!nexusToolsText.includes('image-${String(Date.now())}'), 'nexusTools must not use a Date.now() image name');
  assert.ok(geminiServiceText.includes('saveGeneratedImage'), 'geminiService must save generated images via the shared helper');
  assert.ok(!geminiServiceText.includes('img_${String(Date.now())}'), 'geminiService must not use a Date.now() image name');
});

if (failures.length > 0) {
  console.error(`similar-bugs-routes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`similar-bugs-routes: all ${String(checks)} checks passed.`);
