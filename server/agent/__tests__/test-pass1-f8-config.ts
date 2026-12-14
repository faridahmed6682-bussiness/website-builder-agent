// Pass-1 audit F8 (A15/A24/A25/A30) config regression pins.
//
// Run: npx tsx server/agent/__tests__/test-pass1-f8-config.ts
// Exit 0 on pass, non-zero on failure.
//
// Pins the feasible-in-config fixes so they cannot silently regress:
// env census declared (render.yaml sync:false + .env.example), npm ci
// per-role builds, CI shape, runner XFAIL/SKIP/filter, dead deps gone,
// template floors >= root, PWA prompt/denylist/dev-off.
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string): string => fs.readFileSync(path.join(ROOT, p), 'utf-8');

let failures = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`ok: ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`FAIL: ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const renderYaml = read('render.yaml');
const envExample = read('.env.example');
const ci = read('.github/workflows/ci.yml');
const runner = read('scripts/run-all-tests.mts');
const vite = read('vite.config.ts');
const pkg = JSON.parse(read('package.json')) as {
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};

check('A15-H1 kill switches + lane switches declared sync:false in render.yaml', () => {
  for (const k of ['FREE_TIER_ENABLED', 'FREE_PROVIDER_ZAI_ENABLED', 'FREE_PROVIDER_INFERENCE_NET_ENABLED',
    'FIREBASE_SERVICE_ACCOUNT_JSON', 'AGENT_FIRESTORE_UID', 'GROQ_API_KEY', 'OPENROUTER_API_KEY',
    'SUPABASE_ACCESS_TOKEN', 'STRIPE_SECRET_KEY', 'SENTRY_AUTH_TOKEN', 'SEARXNG_URL']) {
    assert.ok(new RegExp(`- key: ${k}\\n\\s+sync: false`).test(renderYaml), `${k} must be declared sync: false`);
    assert.ok(new RegExp(`^${k}=$`, 'm').test(envExample), `${k} must be in .env.example (empty)`);
  }
  assert.ok(!renderYaml.includes('dashboard-only'), 'no env var may be dashboard-only anymore');
});

check('A15-H1 .env.example has only empty values and no unread Firebase vars', () => {
  for (const line of envExample.split('\n')) {
    if (/^[A-Z][A-Z0-9_]*=/.test(line)) assert.ok(/^[A-Z][A-Z0-9_]*=$/.test(line), `non-empty example value: ${line}`);
  }
  assert.ok(!envExample.includes('VITE_FIREBASE_STORAGE_BUCKET'));
  assert.ok(!envExample.includes('VITE_FIREBASE_MESSAGING_SENDER_ID'));
  for (const k of ['FREEAI_API_TOKEN', 'FREE_TIER_IDENTITY_SALT', 'ZAI_API_KEY', 'LONGCAT_API_KEY']) {
    assert.ok(new RegExp(`^${k}=$`, 'm').test(envExample), `${k} missing from .env.example`);
  }
});

check('A15-H2/A25-01 npm ci per-role builds, branch + buildFilter, heap cap on start only', () => {
  assert.ok(renderYaml.includes('buildCommand: npm ci --include=dev && npm run build:api'));
  assert.ok(renderYaml.includes('buildCommand: npm ci --include=dev && npm run build:worker'));
  assert.ok(!/buildCommand: npm install/.test(renderYaml));
  assert.strictEqual((renderYaml.match(/branch: main/g) ?? []).length, 2);
  assert.strictEqual((renderYaml.match(/buildFilter:/g) ?? []).length, 2);
  assert.ok(!/^\s+- key: NODE_OPTIONS/m.test(renderYaml), 'NODE_OPTIONS env must not heap-cap builds');
  assert.ok(pkg.scripts['build:api']?.includes('vite build'));
  assert.ok(!pkg.scripts['build:worker']?.includes('vite build'), 'worker build must not pay for Vite');
  assert.ok(pkg.scripts.build?.includes('lint:build'), 'build gate uses tsconfig.build.json (A15-L5)');
});

check('A24-H2/H3/M1 runner: xfail sec-h1 (XPASS fails), SKIP surfacing, filter/shard/list, env scrub', () => {
  assert.ok(runner.includes("'server/agent/__tests__/test-sec-h1-close.ts'"));
  assert.ok(runner.includes('XPASS'));
  assert.ok(runner.includes('skipLines'));
  assert.ok(runner.includes('--shard=') && runner.includes('--list'));
  assert.ok(runner.includes('SCRUBBED_ENV') && runner.includes("'FREEAI_API_TOKEN'"));
  // The sec-h1 test itself must remain unweakened: still present.
  assert.ok(fs.existsSync(path.join(ROOT, 'server/agent/__tests__/test-sec-h1-close.ts')));
});

check('A24-H4/A25-08/09 CI: permissions, concurrency, timeout, audit reported, no dup triggers', () => {
  assert.ok(ci.includes('permissions:\n  contents: read'));
  assert.ok(ci.includes('cancel-in-progress: true'));
  assert.ok(ci.includes('timeout-minutes: 45'));
  assert.ok(ci.includes('npm audit --audit-level=high'));
  assert.ok(ci.includes("branches: [main]"));
});

check('A25-06/A30-M4 dead deps removed; placement fixed', () => {
  const all = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const d of ['cors', '@types/cors', 'prismjs', '@types/prismjs', 'react-syntax-highlighter',
    '@types/react-syntax-highlighter', 'autoprefixer', 'aislop']) {
    assert.ok(!(d in all), `${d} is dead and must stay removed`);
  }
  assert.ok('@types/adm-zip' in pkg.devDependencies, 'types belong in devDependencies');
  for (const d of ['typescript', 'esbuild', 'tailwindcss', 'tsx', 'axe-core']) {
    assert.ok(d in pkg.dependencies, `${d} is needed at runtime/build on Render`);
  }
});

check('A25-10 template floors match root floors', () => {
  const root = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const p of ['server/agent/templates/shadcn-admin/package.json',
    'server/agent/scaffold/react-vite/package.json']) {
    const t = JSON.parse(read(p)) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    for (const sec of [t.dependencies ?? {}, t.devDependencies ?? {}]) {
      for (const [k, v] of Object.entries(sec)) {
        if (k in root) assert.strictEqual(v, root[k], `${p}: ${k} floor ${v} != root ${root[k]}`);
      }
    }
  }
});

check('A15-M2/M3/M4/M7 PWA prompt, denylist, dev SW off, loopback dev host', () => {
  assert.ok(vite.includes("registerType: 'prompt'"));
  assert.ok(vite.includes('/^\\/v1\\//') && vite.includes('/^\\/v1$/'));
  assert.ok(vite.includes("enabled: process.env.PWA_DEV === '1'"));
  assert.ok(vite.includes("process.env.VITE_HOST || '127.0.0.1'"));
  assert.ok(!vite.includes('includeAssets'), 'duplicate precache entries (A15-L2)');
  assert.ok(read('src/main.tsx').includes('nexus:sw-update'));
});

check('A24-H1 chromium proofs resolve system Chrome (CI) + CHROME_BIN', () => {
  for (const p of ['scripts/frontend-360-proof.mts', 'scripts/paperclip-e2e-proof.mts']) {
    const t = read(p);
    assert.ok(t.includes('CHROME_BIN') && t.includes('/usr/bin/google-chrome'), p);
  }
});

if (failures > 0) {
  console.error(`test-pass1-f8-config: ${String(failures)} check(s) failed`);
  process.exit(1);
}
console.log('test-pass1-f8-config: all checks passed');
