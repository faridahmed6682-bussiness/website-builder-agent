// Artifacts-explorer scope (2026-12-05): the explorer's "সব ফাইল"
// (All files) view used to open the server's workspace root ('.'), so it
// listed the site's own source (server/, src/, package.json, .github,
// docs, ...). The fix scopes the explorer to projects/ in the UI AND
// enforces it server-side for every call the explorer makes (list-dir,
// glob, file-read, file-write, file-edit) via an `explorer: true` body
// flag — the agent's own file tools send no flag and keep their
// existing scoping.
//
// Every check below is a NEGATIVE CONTROL: a site path must NOT be
// listable, searchable, readable or writable through an explorer-scoped
// call, while a projects/ path stays fully usable and the session scope
// ("এই সেশন") is unchanged.
//
// Run: npx tsx server/agent/__tests__/test-artifacts-explorer-scope.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: the scope helpers are unit-tested directly
// and the HTTP-route guards (which live inside startServer()) are
// asserted at the source level, the pattern test-r1-server-auth.ts and
// test-r2-ownership.ts already use for the same routes.

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

process.env.SERVER_AUTH_TOKEN = 'test-server-token';

const { isWithinProjectsDir, isExplorerScopedRequest } = await import('../../../server.ts');
const { canonicalizePath } = await import('../pathSafety.ts');
const { normalizeRelPath } = await import('../../../src/components/ArtifactsExplorer.tsx');
const execFilePromise = promisify(execFile);

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const serverText = fs.readFileSync('server.ts', 'utf-8');
const explorerText = fs.readFileSync('src/components/ArtifactsExplorer.tsx', 'utf-8');
const coderViewText = fs.readFileSync('src/components/GoogleAIStudioCoderView.tsx', 'utf-8');

// ---- Scope helper: projects/ only ---------------------------------------
// Canonicalized paths only — a '..' traversal is defeated upstream by
// canonicalizePath (A20-H2) before this helper ever sees the path, so
// 'projects/../server.ts' reaches it as 'server.ts'.
const INSIDE_PROJECTS = [
  'projects',
  'projects/index.html',
  'projects/session_1/index.html',
  'projects/session_1/src/App.tsx',
  'projects/a/b/c.ts',
  // Windows-style separators normalize to '/'.
  'projects\\session_1\\index.html',
];

for (const p of INSIDE_PROJECTS) {
  await check(`within-projects: ${p}`, () => {
    assert.strictEqual(isWithinProjectsDir(p), true, `${p} must count as inside projects/`);
  });
}

const OUTSIDE_PROJECTS = [
  '',
  '.',
  'server.ts',
  'server/agent/geminiService.ts',
  'src/App.tsx',
  'src/components/ArtifactsExplorer.tsx',
  'package.json',
  'package-lock.json',
  'vite.config.ts',
  'tsconfig.json',
  'docs/README.md',
  '.github/workflows/ci.yml',
  'data/session-owners.json',
  // Prefix trap: a sibling directory merely starting with 'projects'
  // is NOT projects/.
  'projectsx/index.html',
  'projects-backup/index.html',
];

for (const p of OUTSIDE_PROJECTS) {
  await check(`outside-projects: ${p || '(empty)'}`, () => {
    assert.strictEqual(isWithinProjectsDir(p), false, `${p || '(empty)'} must NOT count as inside projects/`);
  });
}

// ---- Explorer flag detection ---------------------------------------------
await check('flag: { explorer: true } is explorer-scoped', () => {
  assert.strictEqual(isExplorerScopedRequest({ explorer: true }), true);
});
for (const body of [{}, { explorer: false }, { explorer: 'true' }, { explorer: 1 }, null, undefined, 'explorer']) {
  await check(`flag: ${JSON.stringify(body)} is NOT explorer-scoped`, () => {
    assert.strictEqual(isExplorerScopedRequest(body), false, 'only a boolean true explorer flag scopes a call');
  });
}

// ---- Server: every explorer-used route enforces the scope ---------------
// Each route section must contain the guard, placed AFTER the
// canonicalizePath call (so a symlink / '..' is judged as its target).
function routeSection(startMarker: string, endMarker: string): string {
  const start = serverText.indexOf(startMarker);
  assert.ok(start !== -1, `missing route ${startMarker}`);
  const end = endMarker ? serverText.indexOf(endMarker, start) : serverText.length;
  assert.ok(end !== -1, `missing route end ${endMarker}`);
  return serverText.slice(start, end);
}

const GUARD = "isExplorerScopedRequest(body) && !isWithinProjectsDir(relativePath)";
const GUARD_ERROR = "'Explorer files are limited to projects/'";

for (const [name, start, end] of [
  ['file-read', "app.post('/api/tools/file-read'", "app.post('/api/tools/file-write'"],
  ['file-write', "app.post('/api/tools/file-write'", "app.post('/api/tools/file-edit'"],
  ['file-edit', "app.post('/api/tools/file-edit'", "app.post('/api/tools/glob'"],
] as const) {
  await check(`server: ${name} route refuses non-projects/ explorer calls`, () => {
    const section = routeSection(start, end);
    assert.ok(section.includes(GUARD), `${name} must apply the explorer scope guard`);
    assert.ok(section.includes(GUARD_ERROR), `${name} must refuse with the projects/-only error`);
    assert.ok(
      section.indexOf('canonicalizePath(') !== -1 &&
      section.indexOf('canonicalizePath(') < section.indexOf('isExplorerScopedRequest('),
      `${name} must canonicalize the path BEFORE the explorer guard (A20-H2: symlinks / '..' judged as their target)`,
    );
  });
}

await check('server: list-dir route refuses non-projects/ explorer calls', () => {
  const section = routeSection("app.post('/api/tools/list-dir'", "app.post('/api/tools/move-file'");
  assert.ok(
    section.includes("isExplorerScopedRequest(body) && !isWithinProjectsDir(relSlash)"),
    'list-dir must apply the explorer scope guard to the canonicalized directory',
  );
  assert.ok(section.includes(GUARD_ERROR), 'list-dir must refuse with the projects/-only error');
  assert.ok(
    section.indexOf('canonicalizePath(') < section.indexOf('isExplorerScopedRequest('),
    'list-dir must canonicalize the directory BEFORE the explorer guard',
  );
});

await check('server: glob searches inside projects/ for explorer calls', () => {
  const section = routeSection("app.post('/api/tools/glob'", "app.post('/api/tools/grep'");
  assert.ok(
    section.includes("const searchRoot = explorerScoped ? 'projects' : '.';"),
    'glob must run find inside projects/ (not the workspace root) for explorer calls',
  );
  assert.ok(
    section.includes('if (!isWithinProjectsDir(f)) return false;'),
    'glob must filter every hit to projects/ for explorer calls',
  );
  assert.ok(
    section.includes('isExplorerScopedRequest(body)'),
    'glob must detect the explorer flag',
  );
});

// ---- Audit follow-up L1: symlink FILE inside projects/ -------------------
// find enumerates a symlink file inside projects/ pointing at site
// source, so the route must judge the CANONICAL target, not the
// lexical path — and drop a broken symlink, which has no target.
await check('server: glob judges the canonical target of each hit (L1)', () => {
  const section = routeSection("app.post('/api/tools/glob'", "app.post('/api/tools/grep'");
  assert.ok(
    section.includes('const canonicalRel = path.relative(process.cwd(), canonicalizePath(abs));'),
    'glob must canonicalize each hit before the projects/ check',
  );
  assert.ok(
    section.includes('return isWithinProjectsDir(canonicalRel);'),
    'glob must apply the projects/ check to the canonical path',
  );
  assert.ok(
    section.includes('lstatSync(abs).isSymbolicLink()'),
    'glob must detect symlink hits',
  );
  assert.ok(
    section.includes('if (lstatSync(abs).isSymbolicLink()) statSync(abs);'),
    'glob must drop a broken symlink (statSync throws, filter returns false)',
  );
});

await check('L1: canonical target of a symlink decides projects/ membership', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'artifacts-scope-l1-'));
  try {
    fs.mkdirSync(path.join(tmp, 'projects'));
    fs.writeFileSync(path.join(tmp, 'outside.ts'), '// site source\n');
    fs.writeFileSync(path.join(tmp, 'projects', 'real.ts'), '// project file\n');
    fs.symlinkSync('../outside.ts', path.join(tmp, 'projects', 'link-out.ts'));
    fs.symlinkSync('real.ts', path.join(tmp, 'projects', 'link-in.ts'));
    fs.symlinkSync('../missing.ts', path.join(tmp, 'projects', 'broken.ts'));
    const rel = (abs: string): string => path.relative(tmp, canonicalizePath(abs));
    assert.strictEqual(isWithinProjectsDir(rel(path.join(tmp, 'projects', 'real.ts'))), true, 'real projects/ file stays listed');
    assert.strictEqual(rel(path.join(tmp, 'projects', 'link-out.ts')), 'outside.ts', 'symlink to site source canonicalizes outside projects/');
    assert.strictEqual(isWithinProjectsDir(rel(path.join(tmp, 'projects', 'link-out.ts'))), false, 'symlink to site source must NOT be listed');
    assert.strictEqual(isWithinProjectsDir(rel(path.join(tmp, 'projects', 'link-in.ts'))), true, 'symlink to another projects/ file still lists');
    assert.strictEqual(fs.lstatSync(path.join(tmp, 'projects', 'broken.ts')).isSymbolicLink(), true, 'broken link is a symlink');
    assert.throws(() => fs.statSync(path.join(tmp, 'projects', 'broken.ts')), 'broken symlink has no stat-able target, so the route drops it');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- Audit follow-up L2: explorer glob when projects/ is missing ---------
// find on a missing dir exits 1 — the route must answer { files: [] },
// not a 500. projects/ is created at startup, so this is the
// deleted-while-running case.
await check('server: glob returns { files: [] } when projects/ is missing (L2)', () => {
  const section = routeSection("app.post('/api/tools/glob'", "app.post('/api/tools/grep'");
  assert.ok(
    section.includes("error.message.includes('No such file or directory')"),
    'glob catch must detect the find ENOENT message',
  );
  assert.ok(
    section.includes('return res.json({ files: [] });'),
    'glob catch must answer an empty file list for a missing projects/',
  );
});

await check('L2: find on a missing directory fails with the ENOENT message the route detects', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'artifacts-scope-l2-'));
  try {
    await assert.rejects(
      execFilePromise('find', ['projects', '-name', '*.ts'], { cwd: tmp }),
      (err: unknown) => err instanceof Error && err.message.includes('No such file or directory'),
      'find on a missing projects/ must fail with "No such file or directory"',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await check('server: non-explorer calls keep the old behaviour', () => {
  // The guards are all conditioned on the flag — a call without it
  // (agent tools, templates, ToolsModal) never hits the projects/-
  // only refusal. The glob search root proves the same split.
  assert.ok(serverText.includes("const searchRoot = explorerScoped ? 'projects' : '.';"));
  assert.ok(!serverText.includes("isExplorerScopedRequest(bodyRecord(req))"), 'guards read the already-parsed body, not a fresh parse');
});

// ---- Client: explorer UI never asks for the workspace root ---------------
await check('client: workspace root is projects/, not the server root', () => {
  assert.ok(
    explorerText.includes("const EXPLORER_PROJECTS_ROOT = 'projects';"),
    'explorer must define its workspace root as projects/',
  );
  assert.ok(!explorerText.includes("fetchDir('.')"), 'workspace scope must not fetch dir "."');
  assert.ok(!explorerText.includes("renderTreeNodes('.', 0)"), 'workspace tree must not render from "."');
  assert.ok(!explorerText.includes("{ '.': true }"), 'no expanded-dir state may root at "."');
  assert.ok(
    explorerText.includes('void fetchDir(EXPLORER_PROJECTS_ROOT);'),
    'workspace scope must fetch the projects/ root',
  );
  assert.ok(
    explorerText.includes('renderTreeNodes(EXPLORER_PROJECTS_ROOT, 0)'),
    'workspace tree must render from the projects/ root',
  );
});

await check('client: explorer list-dir + glob calls carry the explorer flag', () => {
  assert.ok(
    explorerText.includes('body: JSON.stringify({ dirPath: key, explorer: true })'),
    'list-dir calls from the explorer must send explorer: true',
  );
  assert.ok(
    explorerText.includes('body: JSON.stringify({ pattern: safePattern, explorer: true })'),
    'glob calls from the explorer must send explorer: true',
  );
});

await check('client: workspace search shows projects/ hits only', () => {
  assert.ok(
    explorerText.includes("return f.startsWith('projects/');"),
    'workspace-scope search must filter hits to projects/',
  );
});

await check('client: opening a file outside projects/ is refused', () => {
  assert.ok(
    explorerText.includes("if (!normalized.startsWith('projects/') && !sessionFiles.includes(normalized)) return;"),
    'handleOpenFile must refuse paths outside projects/ (except legacy session-listed bare paths)',
  );
});

// ---- Audit follow-up L3: normalizeRelPath is '..'-aware ------------------
// 'projects/../server.ts' used to pass the UI gate; it must now
// normalize to 'server.ts' and be refused. The legacy bare-relative
// session-file exception stays intact for genuine session-listed files.
await check('client: normalizeRelPath resolves .. segments (L3)', () => {
  assert.ok(
    explorerText.includes("if (part === '..') {"),
    'normalizeRelPath must handle .. segments',
  );
  assert.strictEqual(normalizeRelPath('projects/../server.ts'), 'server.ts', 'projects/../server.ts must collapse out of projects/');
  assert.strictEqual(normalizeRelPath('projects/session_1/../../server.ts'), 'server.ts', 'double .. must collapse out of projects/');
  assert.strictEqual(normalizeRelPath('../server.ts'), 'server.ts', 'leading .. must not escape to a projects/ path');
  assert.strictEqual(normalizeRelPath('projects/session_1/../session_1/index.html'), 'projects/session_1/index.html', '.. staying inside projects/ still resolves to a projects/ path');
  assert.strictEqual(normalizeRelPath('./projects/index.html'), 'projects/index.html', 'leading ./ still stripped');
  assert.strictEqual(normalizeRelPath('/projects/index.html'), 'projects/index.html', 'leading / still stripped');
  assert.strictEqual(normalizeRelPath('projects\\session_1\\index.html'), 'projects/session_1/index.html', 'backslashes still normalized');
  assert.strictEqual(normalizeRelPath('projects//index.html'), 'projects/index.html', 'empty segments still skipped');
  assert.strictEqual(normalizeRelPath('index.html'), 'index.html', 'legacy bare relative path unchanged');
  assert.strictEqual(normalizeRelPath('src/App.tsx'), 'src/App.tsx', 'legacy bare session path unchanged');
});

await check('client: UI gate refuses the ..-escaped path (L3)', () => {
  // Same gate as handleOpenFile: projects/-prefixed, or a
  // session-listed bare path. A genuine session list never contains
  // a site-root file.
  const sessionFiles = ['projects/session_1/index.html', 'src/App.tsx'];
  const gate = (filePath: string): boolean => {
    const normalized = normalizeRelPath(filePath);
    return normalized.startsWith('projects/') || sessionFiles.includes(normalized);
  };
  assert.strictEqual(gate('projects/../server.ts'), false, 'projects/../server.ts must be refused by the UI gate');
  assert.strictEqual(gate('projects/session_1/../../server.ts'), false, 'projects/session_1/../../server.ts must be refused by the UI gate');
  assert.strictEqual(gate('../server.ts'), false, '../server.ts must be refused by the UI gate');
  assert.strictEqual(gate('projects/session_1/index.html'), true, 'genuine projects/ file still opens');
  assert.strictEqual(gate('projects/session_1/../session_1/index.html'), true, '.. resolving inside projects/ still opens');
  assert.strictEqual(gate('src/App.tsx'), true, 'legacy bare session-listed file still opens');
  assert.strictEqual(gate('server.ts'), false, 'bare site file not in the session list stays refused');
});

// ---- Session scope ("এই সেশন") unchanged ---------------------------------
await check('client: session scope still roots at the session folder', () => {
  // Pass3 F1/F7a pin update: session scope roots at the stem dir
  // projects/<projectDirStem(sessionId)> (the server's on-disk root);
  // safe ids are their own stem, so owner sessions are unchanged.
  assert.ok(
    explorerText.includes('const sessionDirPrefix = currentSessionId ? `projects/${projectDirStem(currentSessionId)}` : null;'),
    'session scope must still root at projects/<sessionId>',
  );
  assert.ok(
    explorerText.includes("useState<'session' | 'workspace'>('session')"),
    'session scope must stay the default',
  );
  assert.ok(
    explorerText.includes('void fetchDir(sessionDirPrefix);'),
    'session scope must still fetch the session folder',
  );
  assert.ok(
    explorerText.includes("normalizeRelPath(`projects/${projectDirStem(currentSessionId)}/index.html`)")
      && !explorerText.includes(": 'projects/index.html'"),
    'default tab must still be the session index.html under projects/',
  );
});

// ---- Coder view: artifact read/write go through the explorer scope -------
await check('client: artifact file-read carries the explorer flag', () => {
  assert.ok(
    coderViewText.includes('body: JSON.stringify({ filePath: selectedArtifact, explorer: true })'),
    'artifact panel file-read must send explorer: true',
  );
});

await check('client: artifact file-write carries the explorer flag', () => {
  assert.ok(
    coderViewText.includes('sessionId: saveSessionId || undefined, explorer: true })'),
    'artifact panel file-write (Step 12 edit/save) must send explorer: true',
  );
});

await check('client: artifact paths stay projects/-rooted', () => {
  // Pass3 F1/F7a pin update: stem-rooted default (see session-scope
  // check above) — same path for safe/owner session ids.
  assert.ok(
    coderViewText.includes("currentSessionId ? `projects/${projectDirStem(currentSessionId)}/index.html` : ''"),
    'selectedArtifact must still default to projects/<session>/index.html',
  );
  assert.ok(
    coderViewText.includes('const target = entryRel\n        ? `projects/${projectDirStem(currentSessionId)}/${entryRel}`'),
    'auto-select must still target a projects/<session>/ entry file',
  );
});

if (failures.length > 0) {
  console.error(`artifacts-explorer-scope: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`artifacts-explorer-scope: all ${String(checks)} checks passed`);
