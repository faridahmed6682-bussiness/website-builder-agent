// RAM Wave 2 S08 — deploy collect budget + streamed release asset
// (R06-1 / R06-6).
//
// Run: npx tsx server/agent/__tests__/test-ram-deploy-collect.ts
// No live services: temp cwd, global fetch stubbed for the GitHub API,
// no GitHub token (release validation must fail before any network).
//
// Cases: a huge project file is stat-skipped without being buffered;
// the 32 MB total budget is enforced with skipped[] reporting; a
// normal project collects lazy (paths+sizes) and pushes byte-identical
// blobs; a file that grows past 1 MB or vanishes between collect and
// upload is skipped+reported, not buffered or fatal; a file swapped
// for a symlink to outside the project after collect is skipped, never
// followed (P09); the github_release 100 MB cap is unchanged, its
// upload streams from disk, and its upload_url is validated
// (https + uploads.github.com) before the token is attached (P09).
import assert from 'node:assert';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.GITHUB_TOKEN = '';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.SERVER_AUTH_TOKEN = '';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const ORIGINAL_CWD = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-ram-deploy-collect-'));
process.chdir(TMP_DIR);

const { collectProjectDir, pushFilesToGitHub, COLLECT_MAX_TOTAL_BYTES } =
  await import('../githubPush.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// GitHub API stub: repo exists, empty (getRef 409). Blob bodies are
// recorded so tests can assert exactly what would be pushed.
const blobs: Array<{ content: string; encoding: string }> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  if (!url.startsWith('https://api.github.com/')) {
    return Promise.resolve(jsonResponse(404, { message: 'unexpected URL in test stub' }));
  }
  if (/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+$/.test(url) && method === 'GET') {
    return Promise.resolve(jsonResponse(200, { html_url: 'https://github.com/test-user/my-shop', default_branch: 'main', private: false }));
  }
  if (/\/git\/ref\//.test(decodeURIComponent(url)) && method === 'GET') {
    return Promise.resolve(jsonResponse(409, { message: 'Git Repository is empty.' }));
  }
  if (/\/git\/blobs$/.test(url) && method === 'POST') {
    const body = JSON.parse(String(init?.body || '{}')) as { content: string; encoding: string };
    blobs.push(body);
    return Promise.resolve(jsonResponse(201, { sha: `blob-${String(blobs.length)}` }));
  }
  if (/\/git\/trees$/.test(url) && method === 'POST') {
    return Promise.resolve(jsonResponse(201, { sha: 'tree-x' }));
  }
  if (/\/git\/commits$/.test(url) && method === 'POST') {
    return Promise.resolve(jsonResponse(201, { sha: 'commit-x', html_url: 'https://github.com/test-user/my-shop/commit/commit-x' }));
  }
  if (/\/git\/refs$/.test(url) && method === 'POST') {
    return Promise.resolve(jsonResponse(201, {}));
  }
  return Promise.resolve(jsonResponse(404, { message: 'not found (test stub)' }));
};

async function sparseFile(abs: string, size: number): Promise<void> {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  const handle = await fs.open(abs, 'w');
  try {
    await handle.truncate(size);
  } finally {
    await handle.close();
  }
}

try {
  await check('huge file is stat-skipped, never buffered (R06-1)', async () => {
    const dir = path.join(TMP_DIR, 'projects', 'huge');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'index.html'), '<html>hi</html>\n');
    // 500 MB sparse: buffering it whole was the old behaviour.
    await sparseFile(path.join(dir, 'bundle.bin'), 500 * 1024 * 1024);
    const started = Date.now();
    const { files, skipped } = await collectProjectDir(dir);
    assert.ok(Date.now() - started < 5000, 'collect must not read the huge file');
    assert.deepStrictEqual(files.map((f) => f.repoPath), ['index.html']);
    assert.ok(skipped.some((s) => s === 'bundle.bin (>1 MB)'), `skipped must report it: ${skipped.join(', ')}`);
    // Lazy collect: no retained content at all.
    assert.strictEqual(files[0].content, undefined, 'collect must retain paths+sizes only');
    assert.ok(files[0].sourcePath?.endsWith('index.html'), 'sourcePath recorded for upload-time read');
    assert.strictEqual(files[0].sizeBytes, 16);
  });

  await check('32 MB total budget enforced, overflow reported in skipped[]', async () => {
    assert.strictEqual(COLLECT_MAX_TOTAL_BYTES, 32 * 1024 * 1024);
    const dir = path.join(TMP_DIR, 'projects', 'budget');
    await fs.mkdir(dir, { recursive: true });
    // 40 files of exactly 1 MiB each (sparse — collect must not read).
    for (let i = 0; i < 40; i++) {
      await sparseFile(path.join(dir, `asset-${String(i).padStart(2, '0')}.bin`), 1024 * 1024);
    }
    const { files, skipped } = await collectProjectDir(dir);
    assert.strictEqual(files.length, 32, `exactly the budget fits, got ${String(files.length)}`);
    const total = files.reduce((sum, f) => sum + (f.sizeBytes || 0), 0);
    assert.strictEqual(total, COLLECT_MAX_TOTAL_BYTES, 'retained total must equal the budget, never exceed it');
    assert.strictEqual(skipped.length, 8, `overflow must be reported, got: ${skipped.join(', ')}`);
    assert.ok(
      skipped.every((s) => /over 32 MB deploy budget/.test(s)),
      `every overflow entry names the budget: ${skipped.join(', ')}`,
    );
    assert.ok(files.every((f) => f.content === undefined), 'no file content retained');
  });

  await check('normal project pushes byte-identical blobs (text + binary)', async () => {
    const dir = path.join(TMP_DIR, 'projects', 'normal');
    await fs.mkdir(path.join(dir, 'assets'), { recursive: true });
    const indexHtml = '<!doctype html><title>Shop</title>\n';
    const appJs = 'console.log("shop");\n';
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff, 0x00, 0xfe]);
    await fs.writeFile(path.join(dir, 'index.html'), indexHtml);
    await fs.writeFile(path.join(dir, 'app.js'), appJs);
    await fs.writeFile(path.join(dir, 'assets', 'logo.png'), png);
    const { files, skipped } = await collectProjectDir(dir);
    assert.deepStrictEqual(skipped, []);
    assert.strictEqual(files.length, 3);
    blobs.length = 0;
    const result = await pushFilesToGitHub({
      token: 'test-token',
      owner: 'test-user',
      repo: 'my-shop',
      branch: 'main',
      message: 'deploy',
      files,
    });
    assert.strictEqual(result.filesPushed, 3);
    assert.deepStrictEqual(result.skipped, []);
    const texts = blobs.filter((b) => b.encoding === 'utf-8').map((b) => b.content).sort();
    assert.deepStrictEqual(texts, [appJs, indexHtml].sort(), 'text blobs must be byte-identical');
    const binaries = blobs.filter((b) => b.encoding === 'base64');
    assert.strictEqual(binaries.length, 1, 'png must push as base64');
    assert.ok(Buffer.from(binaries[0].content, 'base64').equals(png), 'binary blob must be byte-identical');
  });

  await check('file grown past 1 MB / vanished after collect is skipped at upload, not fatal', async () => {
    const dir = path.join(TMP_DIR, 'projects', 'mutating');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'index.html'), '<html>ok</html>\n');
    await fs.writeFile(path.join(dir, 'grown.js'), 'small\n');
    await fs.writeFile(path.join(dir, 'gone.js'), 'small\n');
    const { files } = await collectProjectDir(dir);
    assert.strictEqual(files.length, 3);
    await sparseFile(path.join(dir, 'grown.js'), 50 * 1024 * 1024);
    await fs.rm(path.join(dir, 'gone.js'));
    blobs.length = 0;
    const result = await pushFilesToGitHub({
      token: 'test-token',
      owner: 'test-user',
      repo: 'my-shop',
      branch: 'main',
      message: 'deploy',
      files,
    });
    assert.strictEqual(result.filesPushed, 1, 'only index.html pushes');
    assert.ok(result.skipped.some((s) => s === 'grown.js (>1 MB)'), `grown reported: ${result.skipped.join(', ')}`);
    assert.ok(result.skipped.some((s) => s.startsWith('gone.js')), `gone reported: ${result.skipped.join(', ')}`);
    assert.strictEqual(blobs.length, 1, 'oversize/vanished files never reach the blob API');
  });

  await check('file swapped for a symlink after collect is skipped, never followed (P09)', async () => {
    const dir = path.join(TMP_DIR, 'projects', 'swap');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'index.html'), '<html>ok</html>\n');
    await fs.writeFile(path.join(dir, 'swapped.js'), 'console.log("clean");\n');
    // Secret OUTSIDE the project: if the upload read followed the
    // swapped-in symlink, these bytes would be pushed under the
    // clean repoPath swapped.js to a possibly public repo.
    const secretMarker = 'OUTSIDE-PROJECT-SECRET-MARKER';
    const outside = path.join(TMP_DIR, 'outside-secret.txt');
    await fs.writeFile(outside, secretMarker + '\n');
    const { files } = await collectProjectDir(dir);
    assert.strictEqual(files.length, 2);
    await fs.rm(path.join(dir, 'swapped.js'));
    await fs.symlink(outside, path.join(dir, 'swapped.js'));
    blobs.length = 0;
    const result = await pushFilesToGitHub({
      token: 'test-token',
      owner: 'test-user',
      repo: 'my-shop',
      branch: 'main',
      message: 'deploy',
      files,
    });
    assert.strictEqual(result.filesPushed, 1, 'only index.html pushes');
    assert.ok(
      result.skipped.some((x) => x === 'swapped.js (symlink at upload)'),
      `symlink swap must be skipped+reported: ${result.skipped.join(', ')}`,
    );
    assert.strictEqual(blobs.length, 1, 'symlinked file never reaches the blob API');
    assert.ok(
      !blobs.some((b) => b.content.includes(secretMarker)),
      'outside-project bytes must never be pushed',
    );
  });

  await check('github_release: 100 MB cap unchanged, upload streams (R06-6)', async () => {
    const nexus = await import('../nexusTools.ts');
    // Sparse 101 MiB asset at the workspace root: stat-rejected before
    // any read or network call, with the same cap message as before.
    await sparseFile(path.join(TMP_DIR, 'big.zip'), 101 * 1024 * 1024);
    const tooBig = (await nexus.executeNexusTool(
      'github_release',
      { owner: 'o', repo: 'r', tag: 'v1', assetPath: 'big.zip' },
      { sessionId: 's1', pairingId: null },
    )) as Record<string, unknown>;
    assert.strictEqual(
      String(tooBig.error || ''),
      'Asset is too large (100 MB cap for uploads through this tool).',
      `cap message must be unchanged: ${JSON.stringify(tooBig)}`,
    );
    // A small asset still passes validation (fails only on no token) —
    // the streamed path does not over-block the owner flow.
    await fs.writeFile(path.join(TMP_DIR, 'small.zip'), 'PK-small');
    const small = (await nexus.executeNexusTool(
      'github_release',
      { owner: 'o', repo: 'r', tag: 'v1', assetPath: 'small.zip' },
      { sessionId: 's1', pairingId: null },
    )) as Record<string, unknown>;
    assert.ok(
      /not connected/i.test(String(small.error || '')),
      `small asset must pass validation: ${JSON.stringify(small)}`,
    );
    // Source pin: streamed upload, no whole-file buffer, no Octokit
    // uploadReleaseAsset copy.
    const srcPath = path.join(ORIGINAL_CWD, 'server/agent/nexusTools.ts');
    assert.ok(existsSync(srcPath), 'nexusTools.ts must exist at the repo root cwd');
    const src = await fs.readFile(srcPath, 'utf-8');
    assert.ok(src.includes('createReadStream()'), 'asset must stream from its handle');
    assert.ok(src.includes('rel.upload_url'), 'upload must target the release upload_url');
    assert.ok(!src.includes('octokit.rest.repos.uploadReleaseAsset'), 'Octokit whole-buffer upload must be gone');
    assert.ok(!src.includes('assetBuf'), 'no retained asset Buffer may remain');
    assert.ok(
      src.includes('validateReleaseUploadUrl(rel.upload_url)'),
      'upload_url must be validated before the token is attached (P09)',
    );
  });

  await check('release upload_url validation: https + uploads.github.com only (P09)', async () => {
    const nexus = await import('../nexusTools.ts');
    const validate = nexus.validateReleaseUploadUrl;
    assert.strictEqual(typeof validate, 'function', 'validator must be exported');
    const legit = 'https://uploads.github.com/repos/o/r/releases/1/assets';
    assert.strictEqual(validate(legit + '{?name,label}'), legit, 'template stripped, legit host passes');
    assert.strictEqual(validate(legit), legit, 'plain legit URL passes');
    const rejected: unknown[] = [
      'http://uploads.github.com/repos/o/r/releases/1/assets{?name,label}', // not https
      'https://evil.example/repos/o/r/releases/1/assets{?name,label}', // wrong host
      'https://uploads.github.com.evil.example/assets{?name,label}', // suffix trick
      'https://uploads.github.com@evil.example/assets{?name,label}', // userinfo trick
      'https://user:pass@uploads.github.com/assets{?name,label}', // embedded credentials
      'https://uploads.github.com:8443/assets{?name,label}', // non-443 port
      'https://api.github.com/repos/o/r/releases/1/assets{?name,label}', // api host is not the upload host
      '',
      undefined,
      null,
      'not a url',
    ];
    for (const bad of rejected) {
      assert.strictEqual(validate(bad), null, `must reject: ${String(bad)}`);
    }
  });
} finally {
  globalThis.fetch = realFetch;
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`ram-deploy-collect: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`ram-deploy-collect: all ${String(checks)} checks passed`);
