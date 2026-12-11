// R2-P1-S19 regression tests (audit round 2, pass 1, slice 19 —
// handoff / persona / Nexus tools & data).
//
// H1  github_release workspace check bypassable (sibling-prefix +
//     symlink) — the check must reject both, before any network call.
// M1  github_import limits enforced only after the full clone — the
//     download must abort while it is over 10 MB, not after.
// M2  github_release orphan on upload failure — verified by code
//     inspection + tsc only (needs a live GitHub release to exercise).
// M3  PR-create tools: draft support (default true), required-field
//     validation, unknown action rejected instead of silent list.
// L1  github_import clone failure leaves a partial destDir.
// L2  parseOwnerRepo unanchored regex silently parses prose /
//     drops trailing segments.
// L3  loadStore validates entry shapes, not just top-level arrays.
// L4  remind due re-surfaces fired reminders forever — clear/ack.
// L5  GitHub write tools validate fields + connected state first.
//
// Run: npx tsx server/agent/__tests__/test-r2p1-s19-handoff-persona.ts
// Exit 0 on pass, non-zero on failure. No live services needed: git is
// faked on PATH, GitHub API calls use a fake token and fail at auth,
// all state lives in a temp cwd (chdir BEFORE importing — the agent
// modules resolve data paths at load), Firestore is absent.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Type } from '@google/genai';

const FAKE_TOKEN = 'ghp_fake_s19_test_token';

process.env.SERVER_AUTH_TOKEN = 'test-server-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = FAKE_TOKEN;
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r2p1-s19-'));
// H1 sibling-prefix fixture: a directory whose name starts with the
// cwd, sitting next to it.
const siblingDir = `${tmpRoot}-backup`;
fs.mkdirSync(siblingDir, { recursive: true });
fs.writeFileSync(path.join(siblingDir, 'secret.zip'), 'OUTSIDE-SECRET');
fs.mkdirSync(path.join(tmpRoot, 'projects'), { recursive: true });
fs.mkdirSync(path.join(tmpRoot, 'data'), { recursive: true });
// In-workspace asset + symlinks (escape vs. stay-inside).
fs.writeFileSync(path.join(tmpRoot, 'real.zip'), 'INSIDE-ASSET');
fs.symlinkSync(path.join(siblingDir, 'secret.zip'), path.join(tmpRoot, 'evil.zip'));
fs.symlinkSync(path.join(tmpRoot, 'real.zip'), path.join(tmpRoot, 'ok-link.zip'));
// L3: a store file with one good and several bad entries per collection
// — must exist BEFORE nexusStore is imported (loadStore caches).
fs.writeFileSync(
  path.join(tmpRoot, 'data', 'nexus-store.json'),
  JSON.stringify({
    goals: [
      { title: 'good goal', progress: 10, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      { title: 42, progress: 0 },
      { progress: 5 },
      'junk',
    ],
    reminders: [
      { id: 'r1', message: 'good reminder', dueAt: '2026-01-01T00:00:00.000Z', fired: false, createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'r2', message: 7, dueAt: '2026-01-01T00:00:00.000Z', fired: false },
    ],
    watches: [
      { id: 'w1', url: 'https://example.com', kind: 'price', selector: '', intervalMinutes: 30, createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'w2', url: 'https://example.com', kind: 'price', selector: '', intervalMinutes: 'soon' },
    ],
    vectorStore: [
      { id: 'v1', text: 'hello', embedding: [], metadata: {} },
      { id: 'v2', text: 5, embedding: [] },
    ],
    deshCache: {},
  }),
  'utf-8',
);
process.chdir(tmpRoot);

// Fake `git` on PATH: fixture clone; `failrepo` exits 1 at once;
// `bigrepo` writes an 11 MB file then sleeps 30 s (the M1 watchdog
// must abort the clone while it sleeps — the post-clone walk alone
// would only refuse after the 30 s sleep).
const fakeBin = path.join(tmpRoot, 'bin');
fs.mkdirSync(fakeBin, { recursive: true });
fs.writeFileSync(
  path.join(fakeBin, 'git'),
  [
    '#!/bin/sh',
    'if [ "$1" = "clone" ]; then',
    '  dest="$5"',
    '  url="$4"',
    '  case "$url" in',
    '    *failrepo*) echo "fake git: clone failed for $url" >&2; exit 1 ;;',
    '    *bigrepo*) mkdir -p "$dest"; head -c 11000000 /dev/zero > "$dest/big.bin"; sleep 30; exit 0 ;;',
    '  esac',
    '  mkdir -p "$dest/src"',
    '  printf "<!doctype html><html><body>imported app</body></html>\\n" > "$dest/index.html"',
    '  printf "export default function App() { return null; }\\n" > "$dest/src/App.tsx"',
    '  printf "# imported\\n" > "$dest/README.md"',
    '  exit 0',
    'fi',
    'echo "fake git: unsupported args: $*" >&2',
    'exit 1',
    '',
  ].join('\n'),
  'utf-8',
);
fs.chmodSync(path.join(fakeBin, 'git'), 0o755);
const origPath = process.env.PATH || '';
process.env.PATH = `${fakeBin}:${origPath}`;

const { loadStore, saveStore } = await import('../nexusStore.ts');
const { isPathInsideDir, parseOwnerRepo, nexusTools } = await import('../nexusTools.ts');
const { setSessionOwnersFileForTests, setSessionOwnersMirrorForTests } = await import('../sessionOwnership.ts');
setSessionOwnersFileForTests(path.join(tmpRoot, 'data', 'session-owners.json'));
setSessionOwnersMirrorForTests(null);
const { executeServerTool } = await import('../geminiService.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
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

const LEGACY = { sessionId: 's19-test', pairingId: null } as const;
type ToolRes = Record<string, unknown>;
async function tool(name: string, args: Record<string, unknown>): Promise<ToolRes> {
  return (await executeServerTool(name, args, undefined, LEGACY)) as ToolRes;
}
function errOf(res: ToolRes): string {
  return String(res.error || '');
}

function importDirs(prefix: string): string[] {
  return fs.readdirSync(path.join(tmpRoot, 'projects')).filter((d) => d.startsWith(prefix));
}

// --- L3: loadStore drops bad entries, keeps good ones (runs first:
// loadStore caches, so the bad file must be read before any tool call).
await check('L3 loadStore drops bad entries and keeps good ones', async () => {
  const store = await loadStore();
  assert.strictEqual(store.goals.length, 1, `expected 1 good goal, got ${String(store.goals.length)}`);
  assert.strictEqual(store.goals[0]?.title, 'good goal');
  assert.strictEqual(store.reminders.length, 1, `expected 1 good reminder, got ${String(store.reminders.length)}`);
  assert.strictEqual(store.watches.length, 1, `expected 1 good watch, got ${String(store.watches.length)}`);
  assert.strictEqual(store.vectorStore.length, 1, `expected 1 good vector entry, got ${String(store.vectorStore.length)}`);
  assert.strictEqual(store.vectorStore[0]?.id, 'v1');
});
await check('L3 goals list works on the cleaned store (no TypeError)', async () => {
  const res = await tool('goals', { action: 'list' });
  assert.strictEqual(res.error, undefined, `expected goals list success, got ${JSON.stringify(res)}`);
  assert.ok(String(res.message || '').includes('good goal'), `goals list must include the good goal, got: ${String(res.message || '')}`);
});

// --- H1 helper: trailing-separator check.
await check('H1 isPathInsideDir rejects the sibling-prefix bypass', () => {
  assert.strictEqual(isPathInsideDir(path.join(tmpRoot, 'sub', 'f.zip'), tmpRoot), true);
  assert.strictEqual(isPathInsideDir(tmpRoot, tmpRoot), true);
  assert.strictEqual(isPathInsideDir(path.join(`${tmpRoot}-backup`, 'secret.zip'), tmpRoot), false, 'sibling dir sharing the cwd prefix must be outside');
  assert.strictEqual(isPathInsideDir(path.join(os.tmpdir(), 'other.zip'), tmpRoot), false);
  const evilReal = fs.realpathSync(path.join(tmpRoot, 'evil.zip'));
  assert.strictEqual(isPathInsideDir(evilReal, tmpRoot), false, 'realpath of the escaping symlink must be outside');
  const okReal = fs.realpathSync(path.join(tmpRoot, 'ok-link.zip'));
  assert.strictEqual(isPathInsideDir(okReal, tmpRoot), true, 'realpath of the in-workspace symlink must be inside');
});

// --- L2: parseOwnerRepo is anchored.
await check('L2 parseOwnerRepo accepts owner/repo and full URLs', () => {
  assert.deepStrictEqual(parseOwnerRepo('facebook/react'), { owner: 'facebook', repo: 'react' });
  assert.deepStrictEqual(parseOwnerRepo('https://github.com/facebook/react.git'), { owner: 'facebook', repo: 'react' });
  assert.deepStrictEqual(parseOwnerRepo('github.com/owner/repo'), { owner: 'owner', repo: 'repo' });
  assert.deepStrictEqual(parseOwnerRepo('www.github.com/owner/repo'), { owner: 'owner', repo: 'repo' });
  assert.deepStrictEqual(parseOwnerRepo('https://GitHub.com/owner/repo'), { owner: 'owner', repo: 'repo' });
});
await check('L2 parseOwnerRepo rejects prose, trailing paths and dot segments', () => {
  for (const bad of ['see facebook/react and google/go', 'owner/repo/tree/main', 'owner/repo extra words', 'owner/..', '../repo', 'owner/.', 'just-a-word']) {
    assert.throws(() => parseOwnerRepo(bad), Error, `parseOwnerRepo must reject ${JSON.stringify(bad)}`);
  }
});

// --- L5: no-token GitHub write calls fail with the friendly message
// (run before the token is needed elsewhere; the token is restored after).
await check('L5 create_pr with no token reports GitHub is not connected', async () => {
  delete process.env.GITHUB_TOKEN;
  try {
    const res = await tool('github_create_pr', { owner: 'o', repo: 'r', title: 'T', head: 'b' });
    assert.strictEqual(errOf(res), 'GitHub is not connected. Connect GitHub once in the UI or set GITHUB_TOKEN.', `got: ${JSON.stringify(res)}`);
  } finally {
    process.env.GITHUB_TOKEN = FAKE_TOKEN;
  }
});
await check('L5 create_issue with no token reports GitHub is not connected', async () => {
  delete process.env.GITHUB_TOKEN;
  try {
    const res = await tool('github_create_issue', { owner: 'o', repo: 'r', title: 'T' });
    assert.strictEqual(errOf(res), 'GitHub is not connected. Connect GitHub once in the UI or set GITHUB_TOKEN.', `got: ${JSON.stringify(res)}`);
  } finally {
    process.env.GITHUB_TOKEN = FAKE_TOKEN;
  }
});

// --- M3: declarations carry draft (default true); validation runs
// before any network call; unknown action is an error, not a list.
await check('M3 github_create_pr and github_pull_request declare draft as boolean', () => {
  for (const name of ['github_create_pr', 'github_pull_request']) {
    const decl = nexusTools.find((t) => t.name === name);
    assert.ok(decl, `declaration ${name} must exist`);
    const draft = (decl?.parameters as { properties?: Record<string, { type?: unknown }> } | undefined)?.properties?.draft;
    assert.ok(draft, `${name} must declare a draft parameter`);
    assert.strictEqual(draft.type, Type.BOOLEAN, `${name} draft must be BOOLEAN, got ${String(draft.type)}`);
  }
});
await check('M3 create_pr with an empty title fails with a clear error, not a raw 422', async () => {
  const res = await tool('github_create_pr', { owner: 'o', repo: 'r', title: '', head: 'b' });
  assert.strictEqual(errOf(res), 'title is required.', `got: ${JSON.stringify(res)}`);
});
await check('M3 create_pr with an empty head fails with a clear error', async () => {
  const res = await tool('github_create_pr', { owner: 'o', repo: 'r', title: 'T', head: '' });
  assert.strictEqual(errOf(res), 'head is required.', `got: ${JSON.stringify(res)}`);
});
await check('M3 create_issue with an empty title fails with a clear error', async () => {
  const res = await tool('github_create_issue', { owner: 'o', repo: 'r', title: '' });
  assert.strictEqual(errOf(res), 'title is required.', `got: ${JSON.stringify(res)}`);
});
await check('M3 github_pull_request with a mistyped action errors instead of silently listing', async () => {
  const res = await tool('github_pull_request', { action: 'creat', owner: 'o', repo: 'r' });
  assert.ok(errOf(res).includes('Unknown github_pull_request action'), `got: ${JSON.stringify(res)}`);
  assert.ok(errOf(res).includes('"creat"'), `error must name the bad action, got: ${JSON.stringify(res)}`);
});

// --- H1 via the tool: rejection happens before any network call, so
// the error is exactly the workspace error (on un-fixed code the call
// proceeds to createRelease and fails at auth/network instead).
await check('H1 github_release rejects the sibling-prefix path', async () => {
  const res = await tool('github_release', {
    owner: 'o', repo: 'r', tag: 'v9.9.9-s19',
    assetPath: `../${path.basename(tmpRoot)}-backup/secret.zip`,
  });
  assert.strictEqual(errOf(res), 'assetPath must be inside the workspace.', `got: ${JSON.stringify(res)}`);
});
await check('H1 github_release rejects a symlink escaping the workspace', async () => {
  const res = await tool('github_release', { owner: 'o', repo: 'r', tag: 'v9.9.9-s19', assetPath: 'evil.zip' });
  assert.strictEqual(errOf(res), 'assetPath must be inside the workspace.', `got: ${JSON.stringify(res)}`);
});
await check('H1 github_release still accepts a real in-workspace asset (no over-blocking)', async () => {
  const res = await tool('github_release', { owner: 'o', repo: 'r', tag: 'v9.9.9-s19', assetPath: 'real.zip' });
  assert.ok(!errOf(res).includes('must be inside the workspace'), `in-workspace asset must pass the check, got: ${JSON.stringify(res)}`);
  assert.ok(errOf(res).length > 0, `expected the call to fail later at GitHub auth, got: ${JSON.stringify(res)}`);
});
await check('H1 github_release still accepts an in-workspace symlink to an in-workspace file', async () => {
  const res = await tool('github_release', { owner: 'o', repo: 'r', tag: 'v9.9.9-s19', assetPath: 'ok-link.zip' });
  assert.ok(!errOf(res).includes('must be inside the workspace'), `in-workspace symlink must pass the check, got: ${JSON.stringify(res)}`);
  assert.ok(errOf(res).length > 0, `expected the call to fail later at GitHub auth, got: ${JSON.stringify(res)}`);
});

// --- L4: fired reminders can be acknowledged so due stops re-listing.
await check('L4 remind due lists a fired reminder, clear removes it, due is then empty', async () => {
  const store = await loadStore();
  store.reminders.push({ id: 'rem-fired-1', message: 's19 fired reminder', dueAt: new Date().toISOString(), fired: true, createdAt: new Date().toISOString() });
  await saveStore();
  const due1 = await tool('remind', { action: 'due' });
  assert.ok(String(due1.message || '').includes('s19 fired reminder'), `due must list the fired reminder, got: ${JSON.stringify(due1)}`);
  const cleared = await tool('remind', { action: 'clear' });
  assert.ok(String(cleared.message || '').includes('Cleared 1 fired reminder'), `clear must acknowledge it, got: ${JSON.stringify(cleared)}`);
  const due2 = await tool('remind', { action: 'due' });
  assert.strictEqual(due2.message, 'No fired reminders to surface.', `due must be empty after clear, got: ${JSON.stringify(due2)}`);
});
await check('L4 remind rejects an unknown action naming the valid ones', async () => {
  const res = await tool('remind', { action: 'bogus' });
  assert.strictEqual(errOf(res), 'remind action must be add | list | due | clear.', `got: ${JSON.stringify(res)}`);
});

// --- L1: a failed clone leaves no partial checkout behind.
await check('L1 failed github_import removes the partial destDir', async () => {
  const before = importDirs('import_failrepo_');
  assert.strictEqual(before.length, 0, `no failrepo import dir should exist yet, got: ${before.join(', ')}`);
  const res = await tool('github_import', { repoUrl: 'owner/failrepo' });
  assert.ok(errOf(res).includes('Git clone import failed'), `expected a clone-failure error, got: ${JSON.stringify(res)}`);
  assert.deepStrictEqual(importDirs('import_failrepo_'), [], 'failed import must not leave a partial checkout');
});

// --- M1: the download is aborted while it is over 10 MB. The fake git
// writes 11 MB then sleeps 30 s: the old code only refused after the
// sleep (post-clone walk), so elapsed time discriminates — fixed code
// aborts in ~1 s, un-fixed code takes the full 30 s.
await check('M1 github_import aborts the download while it passes 10 MB', async () => {
  const started = Date.now();
  const res = await tool('github_import', { repoUrl: 'owner/bigrepo' });
  const elapsedMs = Date.now() - started;
  assert.ok(errOf(res).includes('10 MB'), `expected a 10 MB limit refusal, got: ${JSON.stringify(res)}`);
  assert.ok(elapsedMs < 15000, `import must abort during the download, not after the 30 s clone — took ${String(elapsedMs)} ms`);
  assert.deepStrictEqual(importDirs('import_bigrepo_'), [], 'aborted import must not leave a partial checkout');
});

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`\nAll ${String(checks)} r2p1-s19 checks passed!`);
