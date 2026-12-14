// Regression tests for the 5 identified build/runtime/preview issues:
//  1. Permanent invalid-key detection (HTTP 400/403 ACCOUNT_STATE_INVALID / API_KEY_INVALID)
//     and per-user (ownerUid / googleSub) isolation in keyState, router/keys, and orchestrator.
//  2. Antigravity coder failure recording, lease cleanup, and Gemini key rotation
//     (plus fail-fast on incomplete budget exhaustion without rotating).
//  3. Serial React scaffold generation inside verifyBuiltSite before live verification.
//  4. Sandpack preview compatibility: React 19 -> 18.3.1, Vite tsconfig replacement,
//     relative .tsx/.ts import suffix stripping, and content-hash signature updates.
//  5. Pool network retry not suppressed by earlier 429/503 keys + in-place stream retry.
//
// Run: npx tsx server/agent/__tests__/test-identified-fixes.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SERVER_AUTH_TOKEN = 'test-server-token-identified-fixes';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-identified-fixes-'));
await fs.promises.mkdir(path.join(tmpDir, 'data'), { recursive: true });
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const keyState = await import('../keyState.ts');
const { recordRouterKeyFailure } = await import('../../router/keys.ts');
const { antigravityCoderFn } = await import('../antigravityCoder.ts');
const orchestrator = await import('../apiOrchestrator.ts');
const { prepareSandpackConfig } = await import('../../../src/components/SandpackPreview.tsx');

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

// ---------------------------------------------------------------------------
// 1. Invalid-key detection + per-user ownerUid isolation
// ---------------------------------------------------------------------------
console.log('1. Permanent invalid-key detection & per-user ownerUid scoping:');

await check('400/403 ACCOUNT_STATE_INVALID disables only for that ownerUid; bare 403 stays cooldown', async () => {
  const sharedGem = `AIzaFAKE_SHARED_${'A'.repeat(25)}`;
  const viewA = await keyState.recordKeyFailure(
    'gemini',
    sharedGem,
    { status: 400, message: 'PERMISSION_DENIED: ACCOUNT_STATE_INVALID' },
    'uid-alpha',
  );
  assert.strictEqual(viewA.status, 'disabled', 'ACCOUNT_STATE_INVALID on HTTP 400 must disable the key');

  const viewB = await keyState.getKeyState('gemini', sharedGem, 'uid-beta');
  assert.strictEqual(viewB, null, 'uid-beta must stay clean when uid-alpha hit ACCOUNT_STATE_INVALID');

  const bare403Key = `AIzaFAKE_BARE403_${'B'.repeat(24)}`;
  const bareView = await keyState.recordKeyFailure(
    'gemini',
    bare403Key,
    { status: 403, message: 'Forbidden' },
    'uid-alpha',
  );
  assert.strictEqual(bareView.status, 'cooldown', 'bare 403 without invalid-key message must remain a temporary cooldown');
});

await check('recordRouterKeyFailure disables pool key for its googleSub on 403 API_KEY_INVALID', async () => {
  const poolVal = `AIzaFAKE_POOL_${'C'.repeat(26)}`;
  await recordRouterKeyFailure('pool-gemini-k1', 403, null, 'API_KEY_INVALID', 'uid-pool-1', poolVal);
  const st1 = await keyState.getKeyState('gemini', poolVal, 'uid-pool-1');
  const st2 = await keyState.getKeyState('gemini', poolVal, 'uid-pool-2');
  assert.strictEqual(st1?.status, 'disabled');
  assert.strictEqual(st2, null);
});

await check('orchestrator recordKeyCooldown + sharedProviderUses scope by ownerUid', async () => {
  const userKeyVal = `AIzaFAKE_ORCH_${'D'.repeat(26)}`;
  await orchestrator.recordKeyCooldown(
    'pool-gemini-userA',
    60,
    'Google error 400: ACCOUNT_STATE_INVALID',
    'gemini',
    userKeyVal,
    400,
    'uid-orch-A',
  );
  const stA = await keyState.getKeyState('gemini', userKeyVal, 'uid-orch-A');
  const stB = await keyState.getKeyState('gemini', userKeyVal, 'uid-orch-B');
  assert.strictEqual(stA?.status, 'disabled');
  assert.strictEqual(stB, null);

  orchestrator.setSharedProviderUsesForTests('groq', 1000, 'uid-orch-A');
  orchestrator.setSharedProviderUsesForTests('groq', 0, 'uid-orch-B');
  const keyA = {
    id: 'groq-a',
    provider: 'groq',
    name: 'Groq A',
    apiKey: `gsk_${'E'.repeat(40)}`,
    model: 'llama-3.3-70b-versatile',
    isActive: true,
    rpmLimit: 15,
    googleSub: 'uid-orch-A',
  } as const;
  const keyB = {
    ...keyA,
    id: 'groq-b',
    googleSub: 'uid-orch-B',
  };
  assert.strictEqual(orchestrator.selectBestKey([keyA as never], 'groq').key, null);
  assert.strictEqual(orchestrator.selectBestKey([keyB as never], 'groq').key?.id, 'groq-b');
});

// ---------------------------------------------------------------------------
// 2. Antigravity coder failure recording + key rotation
// ---------------------------------------------------------------------------
console.log('2. Antigravity coder failure recording & key rotation:');

await check('antigravityCoderFn records failure, releases failed key lease, and rotates to healthy Gemini key', async () => {
  const k1 = { id: 'gem-1', provider: 'gemini' as const, name: 'Gem 1', key: 'AIzaFAKE_AG_1', source: 'pool' as const, cooldownUntil: 0, uses: 0, googleSub: 'uid-ag' };
  const k2 = { id: 'gem-2', provider: 'gemini' as const, name: 'Gem 2', key: 'AIzaFAKE_AG_2', source: 'pool' as const, cooldownUntil: 0, uses: 0, googleSub: 'uid-ag' };
  const leased: string[] = [];
  const released: string[] = [];
  const recorded: Array<{ keyId: string; status?: number; googleSub?: string | null }> = [];

  const coder = antigravityCoderFn({
    googleSub: 'uid-ag',
    listGeminiKeys: () => Promise.resolve([k1, k2]),
    leaseKeyFn: (apiKey) => {
      leased.push(apiKey);
      return Promise.resolve(true);
    },
    releaseKeyFn: (apiKey) => {
      released.push(apiKey);
      return Promise.resolve();
    },
    recordFailureFn: (keyId, status, _ra, _msg, googleSub) => {
      recorded.push({ keyId, status, googleSub });
      return Promise.resolve();
    },
    startTask: async ({ apiKey, snapshotDir }) => {
      if (apiKey === k1.key) {
        const err = new Error('HTTP 400 ACCOUNT_STATE_INVALID') as Error & { status?: number };
        err.status = 400;
        throw err;
      }
      if (!snapshotDir) throw new Error('expected snapshotDir');
      await fs.promises.writeFile(path.join(snapshotDir, 'App.tsx'), 'export default function App() { return null; }', 'utf-8');
      return {
        interactionId: 'int-ok',
        status: 'completed',
        snapshotDir,
        usage: { total_input_tokens: 10, total_output_tokens: 20, total_tokens: 30, total_cached_tokens: 0 },
      } as never;
    },
  });

  const out = await coder({
    system: 'sys',
    user: 'build dashboard',
    chain: ['gemini-3.8-flash'],
    maxTokens: 4000,
    timeoutMs: 10_000,
    pinKeyId: k1.id,
  });

  assert.strictEqual(out.keyId, 'gem-2');
  assert.ok(out.files?.some((f) => f.rel === 'App.tsx'));
  assert.deepStrictEqual(leased, [k1.key, k2.key]);
  assert.deepStrictEqual(released, [k1.key, k2.key]);
  assert.strictEqual(recorded.length, 1);
  assert.deepStrictEqual(recorded[0], { keyId: 'gem-1', status: 400, googleSub: 'uid-ag' });
});

await check('antigravityCoderFn does NOT rotate or record key failure on incomplete token budget', async () => {
  const k1 = { id: 'gem-1', provider: 'gemini' as const, name: 'Gem 1', key: 'AIzaFAKE_AG_1', source: 'pool' as const, cooldownUntil: 0, uses: 0 };
  const k2 = { id: 'gem-2', provider: 'gemini' as const, name: 'Gem 2', key: 'AIzaFAKE_AG_2', source: 'pool' as const, cooldownUntil: 0, uses: 0 };
  const attempted: string[] = [];
  let recordedFailures = 0;

  const coder = antigravityCoderFn({
    listGeminiKeys: () => Promise.resolve([k1, k2]),
    leaseKeyFn: () => Promise.resolve(true),
    releaseKeyFn: () => Promise.resolve(),
    recordFailureFn: () => { recordedFailures += 1; return Promise.resolve(); },
    startTask: ({ apiKey, snapshotDir }) => {
      attempted.push(apiKey);
      return Promise.resolve({
        interactionId: 'int-budget',
        status: 'incomplete',
        snapshotDir,
        usage: { total_input_tokens: 10, total_output_tokens: 20, total_tokens: 30, total_cached_tokens: 0 },
      } as never);
    },
  });

  await assert.rejects(
    () => coder({ system: 'sys', user: 'build', chain: ['gemini-3.8-flash'], maxTokens: 4000, timeoutMs: 10_000 }),
    /incomplete.*max_total_tokens/i,
  );
  assert.deepStrictEqual(attempted, [k1.key], 'incomplete budget must fail fast without trying a second key');
  assert.strictEqual(recordedFailures, 0);
});

// ---------------------------------------------------------------------------
// 3. Serial React scaffold generation in verifyBuiltSite
// ---------------------------------------------------------------------------
console.log('3. Serial React scaffold generation in verifyBuiltSite:');

await check('verifyBuiltSite scaffolds missing package.json and Vite files for serial React sessions before verification', async () => {
  const sessionId = 'session_serial_react_verify';
  const projectDir = path.join(tmpDir, 'projects', sessionId);
  await fs.promises.mkdir(path.join(projectDir, 'src'), { recursive: true });
  // Gap A: the fixture is a real-npm session — App.tsx imports lucide-react
  // (beyond react/react-dom), so ensureScaffold must treat it as npm, not
  // Sandpack. A react-only App.tsx would correctly no-op here.
  await fs.promises.writeFile(
    path.join(projectDir, 'src', 'App.tsx'),
    'import { ShoppingCart } from \'lucide-react\';\nexport default function App() { return <main><h1>Analytics</h1><ShoppingCart /></main>; }\n',
    'utf-8',
  );
  await fs.promises.writeFile(
    path.join(projectDir, 'index.html'),
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Dashboard</title><meta name="description" content="SaaS analytics dashboard."><meta property="og:title" content="Dashboard"></head><body style="color:#fff;background:#09090b"><div id="root"></div></body></html>',
    'utf-8',
  );

  const events: Array<Record<string, unknown>> = [];
  const realFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = ((url: string | URL): Promise<Response> => {
    const u = new URL(String(url));
    const rel = u.pathname.replace(new RegExp(`^/projects/${sessionId}/`), '');
    const file = path.join(projectDir, rel);
    if (rel !== u.pathname && fs.existsSync(file) && fs.statSync(file).isFile()) {
      return Promise.resolve(new Response(fs.readFileSync(file), { status: 200, headers: { 'content-type': 'text/html' } }));
    }
    return Promise.resolve(new Response('Not found', { status: 404 }));
  }) as typeof fetch;

  try {
    await orchestrator.verifyBuiltSite(`/projects/${sessionId}/index.html`, (ev) => { events.push(ev); }, { sessionId });
    assert.ok(fs.existsSync(path.join(projectDir, 'package.json')), 'package.json must be scaffolded during verifyBuiltSite');
    assert.ok(fs.existsSync(path.join(projectDir, 'src', 'main.tsx')), 'src/main.tsx must be scaffolded during verifyBuiltSite');
    assert.ok(
      events.some((e) => e.type === 'file_modified' && e.filePath === `projects/${sessionId}/package.json`),
      'file_modified SSE event must be emitted for scaffolded package.json',
    );
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  }
});

// ---------------------------------------------------------------------------
// 4. Sandpack preview compatibility
// ---------------------------------------------------------------------------
console.log('4. Sandpack preview compatibility:');

await check('prepareSandpackConfig down-levels React 19, replaces Vite tsconfig, strips .tsx imports, and hashes content', () => {
  const cfgA = prepareSandpackConfig(
    {
      '/tsconfig.json': JSON.stringify({ compilerOptions: { moduleResolution: 'bundler', allowImportingTsExtensions: true } }),
      '/src/main.tsx': "import App from './App.tsx';\nimport './index.css';\nexport default App;",
      '/src/App.tsx': 'export default function App() { return <div>AAA</div>; }',
      '/src/index.css': '@import "tailwindcss";\nbody { color: white; }',
    },
    { react: '^19.0.1', 'react-dom': '^19.0.1', recharts: '^2.12.0' },
    '/src/main.tsx',
  );

  assert.strictEqual(cfgA.dependencies.react, '^18.3.1');
  assert.strictEqual(cfgA.dependencies['react-dom'], '^18.3.1');
  assert.strictEqual(cfgA.dependencies.recharts, '^2.12.0');

  const tsConfigParsed = JSON.parse(cfgA.sandpackFiles['/tsconfig.json'].code) as {
    compilerOptions: { moduleResolution?: string; jsx?: string };
  };
  assert.strictEqual(tsConfigParsed.compilerOptions.moduleResolution, 'node');
  assert.strictEqual(tsConfigParsed.compilerOptions.jsx, 'react-jsx');

  const mainCode = cfgA.sandpackFiles['/src/main.tsx'].code;
  assert.ok(mainCode.includes("import App from './App';"), `relative .tsx extension must be stripped, got: ${mainCode}`);
  assert.ok(mainCode.includes("import './index.css';"), 'CSS imports must stay untouched');

  // Same length edit must change signature
  const cfgB = prepareSandpackConfig(
    {
      '/src/App.tsx': 'export default function App() { return <div>BBB</div>; }',
    },
    { react: '^18.3.1' },
  );
  const cfgC = prepareSandpackConfig(
    {
      '/src/App.tsx': 'export default function App() { return <div>CCC</div>; }',
    },
    { react: '^18.3.1' },
  );
  assert.notStrictEqual(cfgB.signature, cfgC.signature, 'same-length content edit must produce a distinct signature');
});

// ---------------------------------------------------------------------------
// 5. Pool network retry guard
// ---------------------------------------------------------------------------
console.log('5. Pool network retry guard:');

await check('pool network retry is not suppressed by earlier 429/503 attempts (source)', async () => {
  const src = await fs.promises.readFile(path.join(REPO_ROOT, 'server/agent/apiOrchestrator.ts'), 'utf-8');
  assert.ok(src.includes('if (sawNetworkError && !sawDailyFreeLimit && !sawAuthError && !didNetworkRetry)'));
  assert.ok(!src.includes('!sawRateLimit && !sawProviderOverload && !didNetworkRetry'));
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
