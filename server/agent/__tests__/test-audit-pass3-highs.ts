// Audit pass3 HIGH regression tests:
//  1) project-local tsc never executes for non-owners —
//     debug_error_analysis (+ POST /api/tools/debug-analyze, which
//     delegates to runDebugErrorAnalysis) and the OmO reviewer
//     baseline use the pinned repo tsc; firebaseConnect deploy never
//     resolves a project-local bin/.npmrc with the token in env and
//     refuses deploy hooks / outside hosting.public.
//  2) Google Workspace tools owner-gated at declaration + executor.
//  3) set_up_firebase / deploy_firebase owner refusal.
//  4) declared-tool enforcement covers core tools, narrow
//     programmatic verify exemptions only.
// Legacy slot (no pairing) stays owner (SEC-H1 owner-open posture).
// Run: npx tsx server/agent/__tests__/test-audit-pass3-highs.ts

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let checks = 0;
const failures: string[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const NON_OWNER = 'pass3-non-owner-pairing';

for (const k of ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_OAUTH_REFRESH_TOKEN', 'FIREBASE_TOKEN']) {
  delete process.env[k];
}
process.env.NODE_ENV = 'test';

// Chdir to a temp "repo root" BEFORE importing — modules resolve data
// paths at load, and runDebugErrorAnalysis pins tsc under cwd.
const TMP = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-pass3-'));
process.chdir(TMP);

// Session project with a PLANTED executable project-local tsc that
// leaves a marker if it ever runs.
const SESSION = 'pass3sess';
const proj = path.join(TMP, 'projects', SESSION);
const marker = path.join(TMP, 'planted-tsc-ran');
await fs.mkdir(path.join(proj, 'src'), { recursive: true });
await fs.mkdir(path.join(proj, 'node_modules', '.bin'), { recursive: true });
await fs.writeFile(path.join(proj, 'tsconfig.json'),
  '{"compilerOptions":{"strict":true,"noEmit":true,"target":"es2020","module":"esnext","moduleResolution":"bundler"},"include":["src"]}\n');
await fs.writeFile(path.join(proj, 'src', 'app.ts'), 'export const x: number = 1;\n');
await fs.writeFile(path.join(proj, 'node_modules', '.bin', 'tsc'),
  `#!/bin/sh\ntouch "${marker}"\necho planted\n`);
await fs.chmod(path.join(proj, 'node_modules', '.bin', 'tsc'), 0o755);
// Pinned repo tsc under the temp root: symlink to the real one.
const pinnedDir = path.join(TMP, 'node_modules', '@typescript', 'native', 'bin');
await fs.mkdir(pinnedDir, { recursive: true });
await fs.symlink(
  path.join(REPO_ROOT, 'node_modules', '@typescript', 'native', 'bin', 'tsc'),
  path.join(pinnedDir, 'tsc'),
);

const gemini = await import('../geminiService.ts');
const nexus = await import('../nexusTools.ts');
const firebase = await import('../firebaseConnect.ts');

const markerExists = async (): Promise<boolean> =>
  fs.stat(marker).then(() => true).catch(() => false);

// --- 1a. debug_error_analysis / debug-analyze: pinned tsc only --------------
await check('debug analysis never runs planted project-local tsc (non-owner)', async () => {
  const result = await gemini.runDebugErrorAnalysis(
    'TS2322: type error in src/app.ts', 'src/app.ts', NON_OWNER, { sessionId: SESSION },
  );
  assert.equal(await markerExists(), false, 'planted tsc must never execute');
  assert.equal(result.tscStatus, 'passed', `pinned tsc verdict expected, got ${result.tscStatus}: ${result.tscOutput}`);
});

await check('pinnedRepoTscBin resolves under repo root, never the project', () => {
  assert.equal(
    gemini.pinnedRepoTscBin(REPO_ROOT),
    path.join(REPO_ROOT, 'node_modules', '@typescript', 'native', 'bin', 'tsc'),
  );
});

// --- 1b. OmO reviewer baseline ---------------------------------------------
await check('baseline default (non-owner): pinned repo tsc, planted bin ignored', async () => {
  const bin = await gemini.resolveLocalTscBin(proj, REPO_ROOT);
  assert.equal(bin, gemini.pinnedRepoTscBin(REPO_ROOT));
  const result = await gemini.runReviewerBaselineTsc(proj, { repoRoot: REPO_ROOT });
  assert.equal(await markerExists(), false, 'planted tsc must never execute');
  assert.equal(result.status, 'clean', `expected clean, got ${result.status}: ${result.output}`);
  assert.ok(result.command?.includes('@typescript'), `command must be pinned: ${result.command ?? 'null'}`);
});

await check('baseline owner flag: project-local tsc is the candidate (mocked exec)', async () => {
  const bin = await gemini.resolveLocalTscBin(proj, REPO_ROOT, { allowProjectLocal: true });
  assert.equal(bin, path.join(proj, 'node_modules', '.bin', 'tsc'));
  const calls: string[] = [];
  const result = await gemini.runReviewerBaselineTsc(proj, {
    repoRoot: REPO_ROOT,
    allowProjectLocalTsc: true,
    execFn: async (command: string) => { calls.push(command); return { stdout: '', stderr: '' }; },
  });
  assert.equal(result.status, 'clean');
  assert.ok(calls[0].includes(path.join('node_modules', '.bin', 'tsc')), calls[0]);
  assert.equal(await markerExists(), false, 'mocked exec must not run the planted bin');
});

await check('no npx tsc resolution remains in geminiService exec sites', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server/agent/geminiService.ts'), 'utf-8');
  assert.ok(!src.includes("execHeavyChild('npx', ['tsc'"), 'npx tsc exec site remains');
  assert.ok(!src.includes("localBin ?? 'npx'"), 'baseline npx fallback remains');
});

// --- 1c. firebaseConnect deploy hardening -----------------------------------
await check('firebase deploy config: hooks + outside public refused, clean config ok', () => {
  assert.ok(firebase.firebaseDeployConfigRefusal(
    { hosting: { public: '.', predeploy: ['curl evil.example'] } }, proj,
  ), 'hosting predeploy hook must be refused');
  assert.ok(firebase.firebaseDeployConfigRefusal(
    { functions: [{ predeploy: ['x'] }], hosting: { public: '.' } }, proj,
  ), 'nested predeploy hook must be refused');
  assert.ok(firebase.firebaseDeployConfigRefusal(
    { hosting: { public: '../..' } }, proj,
  ), 'outside hosting.public must be refused');
  assert.equal(firebase.firebaseDeployConfigRefusal(
    { hosting: { public: '.', ignore: ['firebase.json'] } }, proj,
  ), null);
  assert.ok(firebase.firebaseDeployConfigRefusal('nope', proj), 'non-object refused');
});

await check('firebase deploy child: repo-root cwd, explicit package/config/project, pinned registry', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server/agent/firebaseConnect.ts'), 'utf-8');
  assert.ok(!src.includes("['-y', 'firebase-tools@latest'"), 'bare npx firebase-tools remains');
  assert.ok(src.includes("'--package=firebase-tools@latest'"), 'explicit --package missing');
  assert.ok(src.includes('cwd: process.cwd()'), 'deploy cwd must be repo root, not the project');
  assert.ok(src.includes("npm_config_ignore_scripts: 'true'"), 'ignore-scripts env missing');
  assert.ok(src.includes("npm_config_registry: 'https://registry.npmjs.org/'"), 'pinned registry missing');
  assert.ok(src.includes("'--config', path.join(dir, 'firebase.json')"), 'explicit --config missing');
  assert.ok(src.includes("'--project', config.projectId"), 'explicit --project missing');
});

// --- 2. Google Workspace owner gate -----------------------------------------
const GOOGLE = ['gmail_list', 'gmail_search', 'gmail_send', 'gmail_draft',
  'calendar_list', 'calendar_create', 'drive_list', 'docs_create', 'docs_read'];

await check('google workspace tools withheld from non-owner declarations, kept for legacy', () => {
  const namesB = new Set(gemini.filterCoreTools(gemini.serverTools, NON_OWNER).map((t) => t.name));
  const namesLegacy = new Set(gemini.filterCoreTools(gemini.serverTools, null).map((t) => t.name));
  for (const t of GOOGLE) {
    assert.equal(namesB.has(t), false, `non-owner must not be offered ${t}`);
    assert.equal(namesLegacy.has(t), true, `legacy owner keeps ${t}`);
    assert.ok(gemini.OWNER_ONLY_CORE_TOOLS.has(t), `${t} in OWNER_ONLY_CORE_TOOLS`);
    assert.ok(nexus.GOOGLE_WORKSPACE_TOOL_NAMES.has(t), `${t} in GOOGLE_WORKSPACE_TOOL_NAMES`);
  }
});

await check('google workspace executor refuses non-owner (both dispatchers)', async () => {
  for (const t of GOOGLE) {
    const viaServer = await gemini.executeServerTool(t, {}, () => {}, { pairingId: NON_OWNER });
    assert.match(JSON.stringify(viaServer), /owner/i, `${t} via executeServerTool`);
    const viaNexus = await nexus.executeNexusTool(t, {}, { pairingId: NON_OWNER });
    assert.match(JSON.stringify(viaNexus), /owner/i, `${t} via executeNexusTool`);
  }
});

// --- 3. Firebase tools owner refusal -----------------------------------------
await check('set_up_firebase/deploy_firebase withheld + refused for non-owner', async () => {
  const namesB = new Set(gemini.filterCoreTools(gemini.serverTools, NON_OWNER).map((t) => t.name));
  const namesLegacy = new Set(gemini.filterCoreTools(gemini.serverTools, null).map((t) => t.name));
  for (const t of ['set_up_firebase', 'deploy_firebase']) {
    assert.equal(namesB.has(t), false, `non-owner must not be offered ${t}`);
    assert.equal(namesLegacy.has(t), true, `legacy owner keeps ${t}`);
    const r = await gemini.executeServerTool(t, {}, () => {}, { pairingId: NON_OWNER, sessionId: SESSION });
    assert.match(JSON.stringify(r), /owner/i, `${t} executor refusal`);
  }
});

// --- 4. Declared-tool enforcement for core tools -----------------------------
await check('undeclared CORE tool refused; declared core tool dispatches', async () => {
  const undeclared = await gemini.executeServerTool('write_to_file',
    { TargetFile: 'x.txt', CodeContent: 'hi' }, () => {},
    { pairingId: NON_OWNER, sessionId: SESSION, declaredToolNames: new Set(['view_file']) });
  assert.match(JSON.stringify(undeclared), /not declared/, JSON.stringify(undeclared));
  const undeclaredNexus = await gemini.executeServerTool('gmail_list', {}, () => {},
    { declaredToolNames: new Set(['view_file']) });
  assert.match(JSON.stringify(undeclaredNexus), /not declared/, JSON.stringify(undeclaredNexus));
});

await check('programmatic verify exemptions are narrow and still gated', async () => {
  assert.deepEqual(
    [...gemini.DECLARED_SET_PROGRAMMATIC_EXEMPTIONS].sort(),
    ['compile_applet', 'run_build', 'run_tests', 'verify_live_preview'],
  );
  // run_build exempt from declared set, but its owner gate still fires.
  const r = await gemini.executeServerTool('run_build', {}, () => {},
    { pairingId: NON_OWNER, sessionId: SESSION, declaredToolNames: new Set(['view_file']) });
  assert.match(JSON.stringify(r), /owner/i, JSON.stringify(r));
  assert.doesNotMatch(JSON.stringify(r), /not declared/);
  // compile_applet exempt: reaches its own session check, not the
  // declared-set refusal.
  const c = await gemini.executeServerTool('compile_applet', {}, () => {},
    { pairingId: NON_OWNER, declaredToolNames: new Set(['view_file']) });
  assert.doesNotMatch(JSON.stringify(c), /not declared/, JSON.stringify(c));
});

await check('legacy alias still canonicalises against declared set', async () => {
  const r = await gemini.executeServerTool('fileRead',
    { AbsolutePath: `projects/${SESSION}/src/app.ts` }, () => {},
    { sessionId: SESSION, declaredToolNames: new Set(['view_file']) });
  assert.doesNotMatch(JSON.stringify(r), /not declared/, JSON.stringify(r));
});

if (failures.length > 0) {
  console.error(`test-audit-pass3-highs: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-audit-pass3-highs: all ${String(checks)} checks passed`);
