// A20 SECURITY cluster (2026-12-02) — negative controls for every High.
//
// Every check below is a NEGATIVE CONTROL: an unauthorized caller, a
// symlinked path, or a secret-shaped file must be REFUSED — each
// assertion FAILS on the old behaviour and passes only with the fix.
//
// Run: npx tsx server/agent/__tests__/test-a20-security.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: all state lives in a temp cwd's data/ dir
// (chdir BEFORE importing — the agent modules resolve data paths at
// load), keys are fake values, no network is touched (testApiKey itself
// is never called — its sanitiser is a pure function tested directly).
// Route-level gates that live inside startServer() (git-commit,
// system-logs, detect-secrets, verify-token, file-delete force gate,
// github/sync credential helper, router timing-safe compare) are
// asserted at the source level, the pattern test-r1-server-auth.ts
// already uses for the same routes — plus the gate predicate they all
// share (isOwnerRequest) is exercised functionally.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import { symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import AdmZip from 'adm-zip';

const PAIRING_B = 'bb'.repeat(16);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

process.env.SERVER_AUTH_TOKEN = 'a20-test-server-token-0123456789abcdef';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = 'test-gemini-key';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-a20-'));
const OUTSIDE_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-a20-outside-'));
process.chdir(TMP_DIR);

// --- Fixtures ---------------------------------------------------------------
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_test'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_a'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_test', 'index.html'), '<html>test</html>\n', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_test', 'app.js'), 'console.log("hi");\n', 'utf-8');
// Outside file that must never leak through a symlink.
await fs.writeFile(path.join(OUTSIDE_DIR, 'secret.txt'), 'outside-marker-must-never-leak\n', 'utf-8');
await symlink(OUTSIDE_DIR, path.join(TMP_DIR, 'projects', 'session_test', 'leak'));
// Symlink to data/ — the H2 escape into the key stores.
await fs.writeFile(path.join(TMP_DIR, 'data', 'router-keys.json'), '{"keys":[]}\n', 'utf-8');
await symlink(path.join(TMP_DIR, 'data'), path.join(TMP_DIR, 'projects', 'session_test', 'leak2'));
// Firebase-wired project for the backup/clone/snapshot tests. The AIza
// value is a FAKE marker, never a real key.
const FAKE_FIREBASE_KEY = 'AIzaFakeKeyForTest000000000000000000';
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', 'index.html'), '<html>shop</html>\n', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', 'app.js'), 'console.log("shop");\n', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', 'style.css'), 'body{}\n', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', 'firebase.js'), `export const apiKey = "${FAKE_FIREBASE_KEY}";\n`, 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', '.env'), 'SECRET=not-a-real-key\n', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', '.env.staging'), 'SECRET=not-a-real-key\n', 'utf-8');
// Corrupt secrets file for the H38 loadSecrets test (run late — it renames it).
await fs.writeFile(path.join(TMP_DIR, '.secrets.json'), '{invalid json', 'utf-8');

const { isOwnerRequest } = await import('../../auth.ts');
const { isForbiddenToolFile } = await import('../../../server.ts');
const { isSecretBasename, isArchiveExcludedBasename } = await import('../secretDenyList.ts');
const { canonicalizePath, canonicalInside } = await import('../pathSafety.ts');
const { dirContainsSecret, isSecretRelativePath, executeServerTool } = await import('../geminiService.ts');
const { sessionFileTarget } = await import('../parallelBuild.ts');
const { streamBackup, cloneProject } = await import('../memory.ts');
const { createVersion } = await import('../versions.ts');
const { loadSecrets, sanitizeTestKeyError, addSystemLog, getSystemLogs } = await import('../apiOrchestrator.ts');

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

function errText(r: unknown): string {
  return !!r && typeof r === 'object' && typeof (r as Record<string, unknown>).error === 'string'
    ? (r as Record<string, string>).error
    : '';
}

// ---------------------------------------------------------------------------
// M3 (audit slice 29): the H40/M85 "no key material" checks used to
// assert exactly ONE fake key value plus a three-name filename ban —
// a backup leaking a different secret (any other key value, or the
// same Firebase key under another filename) passed. The checks below
// now scan every archived/cloned/snapshotted file's CONTENT against
// generic secret shapes (any Google/Groq/GitHub key, any PEM key, any
// apiKey/client_secret/SECRET assignment), and gate every filename
// through production's own deny lists (isSecretBasename /
// isArchiveExcludedBasename) instead of a hand-kept three-name list.
// The fake Firebase key is still asserted explicitly too — it proves
// the generic AIza pattern fires on a real key-shaped value.
// ---------------------------------------------------------------------------
const SECRET_CONTENT_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /AIza[0-9A-Za-z_-]{10,}/, label: 'Google API key (AIza…)' },
  { re: /sk-[A-Za-z0-9]{10,}/, label: 'sk- secret key' },
  { re: /gsk_[A-Za-z0-9]{10,}/, label: 'Groq key (gsk_…)' },
  { re: /ghp_[A-Za-z0-9]{10,}/, label: 'GitHub PAT (ghp_…)' },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: 'PEM private key' },
  { re: /\bapiKey\s*[:=]/, label: 'apiKey assignment' },
  { re: /client_secret\s*[:=]/i, label: 'client_secret assignment' },
  { re: /\bSECRET\s*=/, label: 'SECRET= assignment' },
];

function assertNoKeyMaterial(content: string, where: string): void {
  for (const { re, label } of SECRET_CONTENT_PATTERNS) {
    assert.strictEqual(re.test(content), false, `${where} must not contain key material (${label})`);
  }
}

function assertNotSecretFile(name: string, where: string): void {
  const base = name.split('/').pop() || '';
  assert.strictEqual(isSecretBasename(base), false, `${where}: ${name} is a secret file by production's deny list`);
  assert.strictEqual(isArchiveExcludedBasename(name), false, `${where}: ${name} is archive-excluded by production's deny list`);
}

// ---------------------------------------------------------------------------
// H1 — OPTIONS no longer bypasses server auth (SUPERSEDED 2026-12-05 by
// the server-lock removal, user order "হ্যাঁ, তালা খুলে দাও"): there is
// no server token anymore, so /api/* is public and the old
// requireServerAuth 401 checks are inverted — the routes must be
// reachable WITHOUT a token. requireServerAuth still exists in
// server/auth.ts (unmounted; the pair endpoints still use
// checkServerAuthToken), but server.ts must not mount it anywhere.
// ---------------------------------------------------------------------------
await check('H1 (lock removed): server.ts mounts no requireServerAuth on /api', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  assert.strictEqual(src.includes("app.use('/api', requireServerAuth)"), false, '/api must not be gated by requireServerAuth');
  assert.strictEqual(src.includes("app.use('/generated', requireServerAuth"), false, '/generated must not be gated by requireServerAuth');
  assert.strictEqual(src.includes("app.use('/projects', requireServerAuth)"), false, '/projects must not be gated by requireServerAuth');
  assert.strictEqual(src.includes('requireServerAuth'), false, 'server.ts must not reference requireServerAuth at all');
  assert.strictEqual(src.includes('initServerAuth()'), false, 'server.ts must not initialise the server token anymore');
});
await check('H1: no app.all() tool route remains in server.ts', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  assert.strictEqual(src.includes('app.all('), false, 'the four claw routes must use explicit methods');
});
await check('H1: auth.ts has no blanket OPTIONS early-return', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server', 'auth.ts'), 'utf-8');
  assert.strictEqual(src.includes("req.method === 'OPTIONS'"), false);
});

// ---------------------------------------------------------------------------
// H2 — canonical paths: symlinks cannot escape confinement
// ---------------------------------------------------------------------------
await check('H2: canonicalizePath resolves a symlinked dir to its target', () => {
  const canon = canonicalizePath(path.join(TMP_DIR, 'projects', 'session_test', 'leak'));
  assert.strictEqual(canon, OUTSIDE_DIR);
});
await check('H2: canonicalInside refuses the symlinked escape', () => {
  assert.strictEqual(canonicalInside(TMP_DIR, path.join(TMP_DIR, 'projects', 'session_test', 'leak', 'secret.txt')), false);
  assert.strictEqual(canonicalInside(TMP_DIR, path.join(TMP_DIR, 'projects', 'session_test', 'index.html')), true);
});
await check('H2: view_file through a symlink to outside the workspace is refused', async () => {
  const r = await executeServerTool('view_file', { AbsolutePath: 'projects/session_test/leak/secret.txt' }, () => {}, { sessionId: 'session_test' });
  assert.ok(errText(r).includes('Access denied'), `expected Access denied, got ${JSON.stringify(r)}`);
  assert.strictEqual(asString(r).includes('outside-marker-must-never-leak'), false);
});
await check('H2: view_file through a symlink to data/ is refused as secret', async () => {
  const r = await executeServerTool('view_file', { AbsolutePath: 'projects/session_test/leak2/router-keys.json' }, () => {}, { sessionId: 'session_test' });
  assert.ok(errText(r).includes('Access denied'), `expected Access denied, got ${JSON.stringify(r)}`);
});
await check('H2: write_to_file through a symlink to outside the workspace is refused', async () => {
  const r = await executeServerTool('write_to_file', { TargetFile: 'projects/session_test/leak/evil.txt', CodeContent: 'x' }, () => {}, { sessionId: 'session_test' });
  assert.ok(errText(r).includes('Access denied'), `expected Access denied, got ${JSON.stringify(r)}`);
  await assert.rejects(fs.stat(path.join(OUTSIDE_DIR, 'evil.txt')));
});
await check('H2: dirContainsSecret follows a symlink to a directory', async () => {
  const scan = path.join(TMP_DIR, 'scan');
  await fs.mkdir(path.join(scan, 'real-secrets'), { recursive: true });
  await fs.writeFile(path.join(scan, 'real-secrets', '.env'), 'K=1\n', 'utf-8');
  await symlink(path.join(scan, 'real-secrets'), path.join(scan, 'link'));
  assert.strictEqual(await dirContainsSecret(scan), true);
  const clean = path.join(TMP_DIR, 'scan-clean');
  await fs.mkdir(clean, { recursive: true });
  await fs.writeFile(path.join(clean, 'app.js'), 'x\n', 'utf-8');
  assert.strictEqual(await dirContainsSecret(clean), false);
});
await check('H2: sessionFileTarget clamps .. escape inside the session dir', () => {
  assert.strictEqual(sessionFileTarget('../evil.html', 's1'), 'projects/s1/evil.html');
  assert.strictEqual(sessionFileTarget('projects/../../server.ts', 's1'), 'projects/s1/server.ts');
  assert.strictEqual(sessionFileTarget('/etc/passwd', 's1'), 'projects/s1/etc/passwd');
  assert.strictEqual(sessionFileTarget('index.html', 's1'), 'projects/s1/index.html');
  assert.strictEqual(sessionFileTarget('assets/app.js', 's1'), 'projects/s1/assets/app.js');
});

// ---------------------------------------------------------------------------
// H38 / M3 / L102 — basename-wide secret deny-list
// ---------------------------------------------------------------------------
const SECRET_PATHS = [
  '.secrets.json.corrupt-1234567890',
  '.secrets.json.tmp-12345',
  'data/.secrets.json.corrupt-1234567890',
  '.env.staging',
  '.env.development',
  '.env.bak',
  'projects/session_a/.env.staging',
  'projects/session_a/router-keys.json',
  'router-keys.json.corrupt-1',
  'secrets.json',
  '.npmrc',
  '.netrc',
  'id_rsa',
  'projects/session_a/id_ed25519',
  'data/github-token-abc.enc.json',
  'google-services.json',
  'projects/session_a/key.pem',
  'projects/session_a/cert.key',
];
// .git/ is denied by the file guards (isForbiddenToolFile /
// isSecretRelativePath), not by the basename function — 'config' alone
// is not a secret name.
const GIT_PATHS = ['.git/config', '.git/HEAD'];
for (const p of SECRET_PATHS) {
  await check(`H38/M3: isSecretBasename denies ${p}`, () => {
    assert.strictEqual(isSecretBasename(p), true, `${p} must be denied`);
  });
  await check(`H38/M3: isForbiddenToolFile denies ${p}`, () => {
    assert.strictEqual(isForbiddenToolFile(p), true, `${p} must never be read through file-read`);
  });
}
for (const p of GIT_PATHS) {
  await check(`H39: isForbiddenToolFile denies ${p}`, () => {
    assert.strictEqual(isForbiddenToolFile(p), true, `${p} must never be read through file-read`);
  });
}
await check('H38/M3: isSecretRelativePath denies .env.* and corrupt variants anywhere', () => {
  assert.strictEqual(isSecretRelativePath('projects/session_a/.env.staging'), true);
  assert.strictEqual(isSecretRelativePath('.secrets.json.corrupt-1'), true);
  assert.strictEqual(isSecretRelativePath('.git/config'), true);
  assert.strictEqual(isSecretRelativePath('projects/session_a/router-keys.json'), true);
});
await check('M3: ordinary project files stay readable (no over-deny)', () => {
  for (const p of ['src/App.tsx', 'projects/session_a/index.html', 'README.md', 'firebase.js', 'src/lib/firebase.ts']) {
    assert.strictEqual(isForbiddenToolFile(p), false, `${p} must stay readable`);
    assert.strictEqual(isSecretRelativePath(p), false, `${p} must stay readable to model tools`);
  }
  assert.strictEqual(isSecretBasename('index.html'), false);
  assert.strictEqual(isSecretBasename('app.js'), false);
});
await check('H40/M85: archive exclusion covers firebase files + secrets', () => {
  assert.strictEqual(isArchiveExcludedBasename('firebase.js'), true);
  assert.strictEqual(isArchiveExcludedBasename('src/lib/firebase.ts'), true);
  assert.strictEqual(isArchiveExcludedBasename('.env.staging'), true);
  assert.strictEqual(isArchiveExcludedBasename('index.html'), false);
  assert.strictEqual(isArchiveExcludedBasename('app.js'), false);
});

// ---------------------------------------------------------------------------
// H40 — streamBackup never carries key material
// ---------------------------------------------------------------------------
await check('H40: backup ZIP of a Firebase-wired project has no key material', async () => {
  const chunks: Buffer[] = [];
  const out = new Writable({
    write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk as Buffer)); cb(); },
  });
  await streamBackup(out);
  const zip = new AdmZip(Buffer.concat(chunks));
  const entries = zip.getEntries();
  const names = entries.map((e) => e.entryName);
  for (const name of names) {
    assertNotSecretFile(name, 'backup ZIP');
    const content = zip.readAsText(name);
    assertNoKeyMaterial(content, `backup ZIP entry ${name}`);
    assert.strictEqual(content.includes(FAKE_FIREBASE_KEY), false, `${name} must not contain the Firebase apiKey`);
  }
  assert.ok(names.some((n) => n === 'projects/session_a/app.js'), 'app.js must still be backed up');
  assert.ok(names.some((n) => n === 'projects/session_a/style.css'), 'style.css must still be backed up');
});
await check('H40/M85: clone drops secret + Firebase files', async () => {
  const cloned = await cloneProject('session_a');
  assert.ok(cloned, 'clone must succeed');
  const dest = path.join(TMP_DIR, 'projects', cloned.sessionId);
  await assert.rejects(fs.stat(path.join(dest, 'firebase.js')));
  await assert.rejects(fs.stat(path.join(dest, '.env')));
  await assert.rejects(fs.stat(path.join(dest, '.env.staging')));
  const appJs = await fs.readFile(path.join(dest, 'app.js'), 'utf-8');
  assert.ok(appJs.includes('shop'));
  // M3: the filename bans above are not the whole property — every
  // cloned file's name AND content must be key-free, so a secret
  // smuggled under another name (or a key pasted into an app file)
  // fails here instead of passing on a three-name list.
  const clonedNames: string[] = [];
  const walkClone = async (dir: string): Promise<void> => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) await walkClone(fp);
      else clonedNames.push(fp);
    }
  };
  await walkClone(dest);
  assert.ok(clonedNames.length > 0, 'clone must contain files to scan');
  for (const fp of clonedNames) {
    assertNotSecretFile(fp, 'clone');
    assertNoKeyMaterial(await fs.readFile(fp, 'utf-8'), `cloned file ${path.relative(dest, fp)}`);
  }
});
await check('M85: version snapshot drops secret + Firebase files', async () => {
  const version = await createVersion('session_a', 'a20 test');
  assert.ok(version, 'snapshot must be created');
  const snapDir = path.join(TMP_DIR, 'data', 'versions', 'session_a', version.id);
  const names: string[] = [];
  const snapPaths: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) await walk(fp);
      else {
        names.push(e.name);
        snapPaths.push(fp);
      }
    }
  };
  await walk(snapDir);
  assert.ok(names.includes('index.html'), 'index.html must be snapshotted');
  for (const banned of ['firebase.js', '.env', '.env.staging']) {
    assert.strictEqual(names.includes(banned), false, `${banned} must not be snapshotted`);
  }
  // M3: same as the backup/clone checks — every snapshotted file's
  // name AND content must be key-free, not just index.html's content
  // against one fake value.
  assert.ok(snapPaths.length > 0, 'snapshot must contain files to scan');
  for (const fp of snapPaths) {
    assertNotSecretFile(fp, 'version snapshot');
    assertNoKeyMaterial(await fs.readFile(fp, 'utf-8'), `snapshot file ${path.relative(snapDir, fp)}`);
  }
  const indexHtml = await fs.readFile(path.join(snapDir, 'index.html'), 'utf-8');
  assert.strictEqual(indexHtml.includes(FAKE_FIREBASE_KEY), false);
});

// ---------------------------------------------------------------------------
// H38 — corrupt secrets are preserved under data/, not the repo root
// ---------------------------------------------------------------------------
await check('H38: loadSecrets moves a corrupt .secrets.json under data/', async () => {
  const loaded = await loadSecrets();
  assert.deepStrictEqual(loaded.filter((k) => !k.id.startsWith('env-')), []);
  const dataFiles = await fs.readdir(path.join(TMP_DIR, 'data'));
  assert.ok(dataFiles.some((f) => f.startsWith('.secrets.json.corrupt-')), 'corrupt copy must be under data/');
  const rootFiles = await fs.readdir(TMP_DIR);
  assert.strictEqual(rootFiles.some((f) => f.startsWith('.secrets.json.corrupt-')), false, 'no corrupt copy at the repo root');
  await assert.rejects(fs.stat(path.join(TMP_DIR, '.secrets.json')));
});

// ---------------------------------------------------------------------------
// M87 — testApiKey failure messages never carry provider text / key material
// ---------------------------------------------------------------------------
await check('M87: sanitiser strips key material and maps to plain words', () => {
  // Key material in the error takes precedence: the whole message is
  // replaced by the generic verify-on-save wording.
  const out1 = sanitizeTestKeyError('API key not valid. Please pass a valid API key. AIzaFakeKeyMaterial1234567890', 'gemini');
  assert.strictEqual(out1.includes('AIza'), false);
  assert.strictEqual(out1.includes('FakeKeyMaterial'), false);
  assert.strictEqual(out1, 'Could not verify this key — check the key and try again.');
  const out2 = sanitizeTestKeyError('Error 401: sk-fake-test-key-material-1234567890abcdef', 'openrouter');
  assert.strictEqual(out2.includes('sk-'), false);
  assert.strictEqual(out2, 'Could not verify this key — check the key and try again.');
  // Without key material, the failure class survives in plain words.
  assert.ok(sanitizeTestKeyError('API key not valid', 'gemini').includes('not accepted'));
  const out3 = sanitizeTestKeyError('quota exceeded for project my-project', 'groq');
  assert.ok(out3.includes('rate-limited'));
  assert.strictEqual(out3.includes('my-project'), false);
  const out4 = sanitizeTestKeyError('Bearer abcdefghijklmnop', 'gemini');
  assert.strictEqual(out4.includes('abcdefghijklmnop'), false);
  assert.strictEqual(sanitizeTestKeyError('', 'gemini'), 'Could not verify this key — check the key and try again.');
});

// ---------------------------------------------------------------------------
// M8 audit — system logs never store key-shaped values
// ---------------------------------------------------------------------------
await check('M8: addSystemLog scrubs key material from details', () => {
  addSystemLog({
    level: 'error',
    category: 'execution',
    message: 'provider failed',
    details: `request failed with key ${FAKE_FIREBASE_KEY} end`,
  });
  const latest = getSystemLogs()[0];
  assert.ok(latest, 'a log entry must exist');
  assert.strictEqual((latest.details || '').includes(FAKE_FIREBASE_KEY), false);
  assert.strictEqual((latest.details || '').includes('AIza'), false);
});

// ---------------------------------------------------------------------------
// H3 / M8 / M86 / L7 / M5 / H39 / L2 — owner gates + route fixes
// (route handlers live inside startServer; asserted at the source level
//  plus the shared gate predicate, isOwnerRequest, functionally.)
// ---------------------------------------------------------------------------
await check('gates: a non-owner pairing is never the owner', () => {
  assert.strictEqual(isOwnerRequest({ headers: { cookie: `nexus_pair_id=${PAIRING_B}` } }), false);
  assert.strictEqual(isOwnerRequest({ headers: {} }), false);
});
await check('H3: git-commit route is owner-gated', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  const at = src.indexOf("app.post('/api/tools/git-commit'");
  assert.ok(at > 0);
  const slice = src.slice(at, src.indexOf('app.post', at + 10));
  assert.ok(slice.includes('isOwnerRequest(req)'), 'git-commit must check isOwnerRequest');
  assert.ok(slice.includes('isSecretBasename'), 'git-commit must refuse secret files (M84)');
});
await check('M8: system-logs GET + DELETE are owner-gated', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  for (const route of ["app.get('/api/system-logs'", "app.delete('/api/system-logs'"]) {
    const at = src.indexOf(route);
    assert.ok(at > 0, `${route} must exist`);
    const slice = src.slice(at, src.indexOf('}));', at));
    assert.ok(slice.includes('isOwnerRequest(req)'), `${route} must check isOwnerRequest`);
  }
});
await check('M86: detect-secrets is owner-gated and returns no preview', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  const at = src.indexOf("app.post('/api/tools/detect-secrets'");
  assert.ok(at > 0);
  const slice = src.slice(at, src.indexOf('app.post', at + 10));
  assert.ok(slice.includes('isOwnerRequest(req)'), 'detect-secrets must check isOwnerRequest');
  assert.strictEqual(slice.includes('preview:'), false, 'detect-secrets must not return the matched line');
  assert.ok(slice.includes('pattern'), 'detect-secrets must report file/line/pattern');
});
await check('L7: verify-token route is owner-gated', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  const at = src.indexOf("app.post('/api/github/verify-token'");
  assert.ok(at > 0);
  const slice = src.slice(at, src.indexOf('app.post', at + 10));
  assert.ok(slice.includes('isOwnerRequest(req)'), 'verify-token must check isOwnerRequest');
});
await check('M5: file-delete requires force for non-empty dirs', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  const at = src.indexOf("app.post('/api/tools/file-delete'");
  assert.ok(at > 0);
  const slice = src.slice(at, src.indexOf('app.post', at + 10));
  assert.ok(slice.includes('force: true'), 'file-delete must gate non-empty dirs on { force: true }');
});
await check('H39: github/sync uses a one-shot credential, never a token remote', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  const at = src.indexOf("app.post('/api/github/sync'");
  assert.ok(at > 0);
  const slice = src.slice(at, src.indexOf('app.post', at + 10));
  assert.ok(slice.includes('isOwnerRequest(req)'), 'github/sync must check isOwnerRequest');
  assert.strictEqual(slice.includes('x-access-token:${token}@'), false, 'no token-bearing remote URL may remain');
  assert.ok(slice.includes('credential.helper'), 'push must use a one-shot credential helper');
  assert.ok(slice.includes("':!projects'"), 'sync must exclude projects/ from staging');
  assert.ok(slice.includes("':!public/generated'"), 'sync must exclude public/generated/ from staging');
});
await check('L2: router key compare is timing-safe', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server', 'router', 'index.ts'), 'utf-8');
  assert.ok(src.includes('timingSafeEqual'), 'router key check must use crypto.timingSafeEqual');
});
await check('M84/H38: .gitignore covers key files + corrupt/tmp secret files', async () => {
  const gitignore = await fs.readFile(path.join(REPO_ROOT, '.gitignore'), 'utf-8');
  for (const entry of ['*.pem', '*.key', 'google-services.json', '.secrets.json.corrupt-*', '.secrets.json.tmp-*']) {
    assert.ok(gitignore.includes(entry), `.gitignore must contain ${entry}`);
  }
});

function asString(r: unknown): string {
  return typeof r === 'string' ? r : JSON.stringify(r);
}

if (failures.length > 0) {
  console.error(`a20-security: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`a20-security: all ${String(checks)} checks passed`);
