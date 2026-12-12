// RAM Wave 2 S15 (R08 Tier 2): octokit (~11 MB RSS) and adm-zip
// (~1 MB RSS) must not load at boot. They are dynamic-imported at the
// bare specifier from server/agent/lazyDeps.ts (cached promise,
// failure not cached) and awaited at each GitHub / ZIP-import call
// site; only `import type` references remain static (erased, free).
//
// Source-scan where the property is textual (no static value import,
// bare-specifier dynamic import, every construction paired with a
// loader await, failure-clearing literals); behavioural where it is
// reachable (the loaders resolve to working constructors, the cache
// returns the identical constructor, and a real GitHub path —
// githubPush.getGitHubLogin against a stubbed fetch — still works
// end to end through the lazy load).
//
// Run: npx tsx server/agent/__tests__/test-ram-lazy-octokit.ts
// No live services: fetch is stubbed; state lives in a temp cwd.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SERVER_AUTH_TOKEN = 'test-server-auth-token-0123456789abcdef';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.NODE_ENV = 'test';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-ram-lazy-octokit-'));
await fs.promises.mkdir(path.join(tmpDir, 'data'), { recursive: true });
process.chdir(tmpDir);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readRepo = (rel: string): Promise<string> => fs.promises.readFile(path.join(REPO_ROOT, rel), 'utf-8');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}`);
  }
}

const CALL_SITE_FILES = [
  'server.ts',
  'server/agent/githubAuth.ts',
  'server/agent/githubPush.ts',
  'server/agent/nexusTools.ts',
];
const sources = new Map<string, string>();
for (const rel of [...CALL_SITE_FILES, 'server/agent/lazyDeps.ts']) {
  sources.set(rel, await readRepo(rel));
}

console.log('S15 — no static octokit/adm-zip value imports:');
await check('no boot-path file statically value-imports octokit or adm-zip', () => {
  for (const [rel, src] of sources) {
    for (const line of src.split('\n')) {
      if (!/^\s*import\b/.test(line)) continue;
      if (!/from\s+['"](?:octokit|adm-zip)['"]/.test(line) && !/^\s*import\s+['"](?:octokit|adm-zip)['"]/.test(line)) continue;
      assert.ok(
        /^\s*import\s+type\b/.test(line),
        `${rel}: static value import must stay lazy: ${line.trim()}`,
      );
    }
    assert.ok(!/require\(\s*['"](?:octokit|adm-zip)['"]\s*\)/.test(src), `${rel}: require() of octokit/adm-zip`);
  }
});

await check('type-only Octokit imports are kept where the type is used', () => {
  for (const rel of ['server/agent/githubPush.ts', 'server/agent/nexusTools.ts']) {
    assert.ok(
      sources.get(rel)?.includes("import type { Octokit } from 'octokit';"),
      `${rel}: expected import type { Octokit }`,
    );
  }
});

console.log('S15 — lazyDeps loader shape:');
await check('dynamic imports use the bare specifiers (bundle preserves them)', () => {
  const src = sources.get('server/agent/lazyDeps.ts') ?? '';
  assert.ok(src.includes("import('octokit')"), "lazyDeps must dynamic-import bare 'octokit'");
  assert.ok(src.includes("import('adm-zip')"), "lazyDeps must dynamic-import bare 'adm-zip'");
  // A local-module dynamic import would be inlined by esbuild (no
  // --splitting) and save nothing — forbid it in the loader.
  assert.ok(!/import\(\s*['"]\./.test(src), 'lazyDeps must not dynamic-import a local module');
});

await check('promises are cached and failures are not cached', () => {
  const src = sources.get('server/agent/lazyDeps.ts') ?? '';
  for (const slot of ['octokitPromise', 'admZipPromise']) {
    assert.ok(src.includes(`if (!${slot})`), `${slot}: cached-promise guard missing`);
    assert.ok(src.includes(`${slot} = null;`), `${slot}: failure must clear the cached promise`);
  }
});

console.log('S15 — every construction is paired with a loader await:');
await check('new Octokit / new AdmZip counts match loader awaits per file', () => {
  for (const rel of CALL_SITE_FILES) {
    const src = sources.get(rel) ?? '';
    const octokitCtors = (src.match(/new Octokit\(/g) || []).length;
    const octokitLoads = (src.match(/await loadOctokit\(\)/g) || []).length;
    assert.ok(octokitCtors > 0, `${rel}: expected Octokit constructions`);
    assert.equal(octokitLoads, octokitCtors, `${rel}: ${octokitCtors} constructions, ${octokitLoads} loader awaits`);
    const zipCtors = (src.match(/new AdmZip\(/g) || []).length;
    const zipLoads = (src.match(/await loadAdmZip\(\)/g) || []).length;
    assert.equal(zipLoads, zipCtors, `${rel}: ${zipCtors} AdmZip constructions, ${zipLoads} loader awaits`);
  }
});

// ---------------------------------------------------------------------------
// Behavioural: loaders + a real GitHub path through the lazy import.
// ---------------------------------------------------------------------------
const { loadAdmZip, loadOctokit } = await import('../lazyDeps.ts');

console.log('S15 — loaders resolve to working constructors:');
await check('loadOctokit caches: identical constructor across calls', async () => {
  const [a, b] = await Promise.all([loadOctokit(), loadOctokit()]);
  assert.equal(typeof a, 'function');
  assert.equal(a, b, 'concurrent loads must share the cached promise');
  assert.equal(await loadOctokit(), a, 'later loads must reuse the cached constructor');
});

await check('loadAdmZip returns the CJS default constructor and round-trips a ZIP', async () => {
  const AdmZip = await loadAdmZip();
  assert.equal(typeof AdmZip, 'function');
  assert.equal(await loadAdmZip(), AdmZip, 'later loads must reuse the cached constructor');
  const zip = new AdmZip();
  zip.addFile('hello.txt', Buffer.from('lazy-zip-ok', 'utf-8'));
  const readBack = new AdmZip(zip.toBuffer());
  assert.equal(readBack.readAsText('hello.txt'), 'lazy-zip-ok');
});

console.log('S15 — GitHub path fixture through the lazy load:');
await check('githubPush.getGitHubLogin works against a stubbed GitHub API', async () => {
  const realFetch = globalThis.fetch;
  const seenAuth: string[] = [];
  globalThis.fetch = ((input: unknown, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === 'https://api.github.com/user') {
      const headers = init?.headers;
      const auth = input instanceof Request
        ? input.headers.get('authorization') || ''
        : headers instanceof Headers
          ? headers.get('authorization') || ''
          : Array.isArray(headers)
            ? (headers.find(([name]) => name.toLowerCase() === 'authorization')?.[1] ?? '')
            : (headers?.authorization || headers?.Authorization || '');
      seenAuth.push(auth);
      if (auth.includes('test-token-s15')) {
        return Promise.resolve(new Response(
          JSON.stringify({ login: 'lazy-user', avatar_url: 'https://example.invalid/avatar.png' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ));
      }
      return Promise.resolve(new Response(
        JSON.stringify({ message: 'Bad credentials' }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      ));
    }
    return Promise.reject(new Error(`Unexpected fetch in test: ${url}`));
  }) as typeof fetch;
  try {
    const { getGitHubLogin } = await import('../githubPush.ts');
    assert.equal(await getGitHubLogin('test-token-s15'), 'lazy-user');
    assert.ok(seenAuth.some((a) => a.includes('test-token-s15')), 'token must reach the GitHub API');
  } finally {
    globalThis.fetch = realFetch;
  }
});

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
