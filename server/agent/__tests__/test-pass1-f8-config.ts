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
import { execFileSync } from 'node:child_process';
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
  assert.ok(runner.includes('SCRUBBED_ENV'));
  // The sec-h1 test itself must remain unweakened: still present.
  assert.ok(fs.existsSync(path.join(ROOT, 'server/agent/__tests__/test-sec-h1-close.ts')));
});

check('A24-H4/A25-08/09 CI: permissions, concurrency, timeout, audit reported, no dup triggers', () => {
  assert.ok(ci.includes('permissions:\n  contents: read'));
  assert.ok(ci.includes("cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}"), 'B15-M3: main never cancelled');
  assert.ok(ci.includes('shard: [1, 2, 3, 4, 5, 6]') && ci.includes('TEST_LOG_DIR') && ci.includes('upload-artifact'), 'C24-H2: 6 weighted shards + artifacts');
  assert.ok(ci.includes('npm run build:api') && ci.includes('npm run build:worker'), 'B15-L3: exact Render builds');
  assert.ok(ci.includes('npm audit --audit-level=high'));
  assert.ok(ci.includes("branches: [main]"));
});

check('A25-06/A30-M4 dead deps removed; placement fixed', () => {
  const all = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const d of ['cors', '@types/cors', 'prismjs', '@types/prismjs', 'react-syntax-highlighter',
    '@types/react-syntax-highlighter', 'autoprefixer', 'aislop']) {
    assert.ok(!(d in all), `${d} is dead and must stay removed`);
  }
  assert.ok(!('@types/adm-zip' in pkg.devDependencies), 'B30-M4: adm-zip ships own types');
  assert.ok('undici' in pkg.dependencies, 'B25-M1: undici direct (SSRF pinning)');
  assert.ok('@typescript/native' in pkg.dependencies, 'B25-M2: runtime tsc not dev-only');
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
  assert.ok(vite.includes('includeManifestIcons: false'), 'B15-L1: icons not duplicated');
  assert.ok(vite.includes('chunkSizeGuard'), 'B15-M5: loud size budget');
  assert.ok(read('src/main.tsx').includes('nexus:sw-update'));
});

check('A24-H1 chromium proofs resolve system Chrome (CI) + CHROME_BIN', () => {
  for (const p of ['scripts/frontend-360-proof.mts', 'scripts/paperclip-e2e-proof.mts']) {
    const t = read(p);
    assert.ok(t.includes('CHROME_BIN') && t.includes('/usr/bin/google-chrome'), p);
    // Full google-chrome on CI needs explicit headless + shm flags
    // or CDP never comes up (headless_shell masks this locally).
    assert.ok(t.includes("'--headless=new'") && t.includes("'--disable-dev-shm-usage'"), p);
  }
});


// --- Pass-2 F8 (B15/B24/B25/B30) ---
check('B15-M1 .env.example has no duplicate names', () => {
  const names = envExample.split('\n')
    .map((l) => /^([A-Z][A-Z0-9_]*)=/.exec(l)?.[1]).filter(Boolean) as string[];
  assert.strictEqual(new Set(names).size, names.length, 'duplicate env names blank filled keys (dotenv last wins)');
});

check('B15-M2/C15-M2 env census derived from shipped code (incl. string-literal reads, per-service)', () => {
  const PLATFORM = new Set(['PORT', 'PATH', 'RENDER', 'RENDER_EXTERNAL_URL', 'NODE_OPTIONS',
    'NEXUS_WORKER_BOOTSTRAPPED', 'PWA_DEV', 'VITE_HOST', 'NODE_ENV', 'SERVICE_ROLE', 'WORKER_TRUST_PROXY', 'DISABLE_HMR']);
  // C30-L2: bannered dead modules are not shipped code — their env
  // reads (OCR_CLI_PATH) must not re-enter the census.
  const DEAD = new Set(['server/agent/motionBrew.ts', 'server/agent/openCodeReview.ts',
    'server/agent/roleTools.ts', 'src/lib/share.ts']);
  const names = new Set<string>();
  const scan = (src: string): void => {
    for (const m of src.matchAll(/(?:process|import\.meta)\.env\.([A-Z][A-Z0-9_]*)/g)) if (m[1]) names.add(m[1]);
    // C15-M2: envNumber('X') / readEnv('X') / envFlag('X') /
    // process.env['X'] / env['X'] string-literal reads — the hole
    // that hid FREE_TIER_WORKER_HOURS_DAY et al.
    for (const m of src.matchAll(/\b(?:envNumber|readEnv|envFlag|envString)\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g)) if (m[1]) names.add(m[1]);
    for (const m of src.matchAll(/(?:process\.env|\benv)\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g)) if (m[1]) names.add(m[1]);
  };
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (!['__tests__', 'skills', 'scaffold', 'templates'].includes(e.name)) walk(rel);
      } else if (/\.(ts|tsx)$/.test(e.name) && !DEAD.has(rel)) scan(read(rel));
    }
  };
  walk('server'); walk('src'); scan(read('server.ts')); scan(read('vite.config.ts'));
  for (const k of ['FREE_TIER_WORKER_HOURS_DAY', 'FREE_TIER_AWAKE_TAIL_MS', 'FREE_TIER_MAX_IDENTITIES_DAY']) {
    assert.ok(names.has(k), `census must see string-literal read ${k}`);
  }
  assert.ok(!names.has('OCR_CLI_PATH'), 'dead-module env must stay out of the census');
  // Per-service: a name declared only on the worker must not pass
  // the api check (the old whole-blob regex allowed exactly that).
  const workerStart = renderYaml.indexOf('name: website-builder-worker');
  assert.ok(workerStart > 0);
  const apiBlock = renderYaml.slice(0, workerStart);
  for (const n of names) {
    if (PLATFORM.has(n)) continue;
    assert.ok(new RegExp(`^${n}=$`, 'm').test(envExample), `${n} missing from .env.example`);
    assert.ok(new RegExp(`- key: ${n}\\n\\s+sync: false`).test(apiBlock), `${n} not sync:false on the API service in render.yaml`);
  }
  // Template-constructed kill switches declared in .env.example
  // must be declared sync:false on the api service too.
  for (const m of envExample.matchAll(/^((?:FREE_PROVIDER|MCP)_[A-Z0-9_]*_ENABLED)=$/gm)) {
    assert.ok(new RegExp(`- key: ${m[1]}\\n\\s+sync: false`).test(apiBlock), `${m[1]} not sync:false on api service`);
  }
  for (const k of ['PWA_DEV', 'VITE_HOST']) {
    assert.ok(new RegExp(`^${k}=$`, 'm').test(envExample), `${k} missing from .env.example`);
  }
});

check('B15-M4/C15-M4/L6 buildFilter + gitignore runtime dirs', () => {
  for (const p of ['server/agent/__tests__/**', 'scripts/*-proof.mts', '.github/**']) {
    assert.strictEqual(renderYaml.split(p).length - 1, 2, `${p} in both buildFilters`);
  }
  assert.ok(!renderYaml.includes('"scripts/**"'), 'C15-M4: scripts/** ignores copy-skills.mjs, a real build input');
  const workerStart = renderYaml.indexOf('name: website-builder-worker');
  const apiBlock = renderYaml.slice(0, workerStart);
  const workerBlock = renderYaml.slice(workerStart);
  assert.ok(!apiBlock.includes('"scripts/copy-skills.mjs"'), 'api must redeploy on copy-skills changes');
  assert.ok(workerBlock.includes('"scripts/copy-skills.mjs"'), 'worker build never runs copy-skills');
  for (const p of ['"src/**"', '"public/**"', '"index.html"', '"vite.config.ts"']) {
    assert.ok(workerBlock.includes(p), `worker filter ignores ${p}`);
    assert.ok(!apiBlock.includes(p), `api filter must NOT ignore ${p}`);
  }
  const gi = read('.gitignore');
  assert.ok(gi.includes('projects/*') && gi.includes('!projects/index.html'));
  assert.ok(gi.includes('public/generated/'));
  for (const p of ['test-logs/', '.test-logs*/', '.nexus_local.db-*']) {
    assert.ok(gi.includes(p), `.gitignore missing ${p}`);
  }
});

check('B24-H1/H3/M3/M4/M8 runner exact XFAIL, derived scrub, argv, floors', () => {
  for (const c of ['wiring: CORS preflight allows X-Nexus-Pairing (SEC-L3)',
    'wiring: /api middleware applies pairingAccessDecision',
    'wiring: /projects mount refuses a missing pairing id',
    'wiring: /generated mount refuses a missing pairing id']) {
    assert.ok(runner.includes(c), c);
  }
  assert.ok(runner.includes('EXPECTED-FAIL MISMATCH'));
  assert.ok(runner.includes("'.env.example'"), 'scrub derived from census');
  assert.ok(runner.includes('unrecognised argument'));
  assert.ok(!runner.includes(": 'npx'"), 'no npx tsx fallback');
});

check('B25/B30 engines, heap start, knip prod, eslint, dependabot, nvmrc', () => {
  const full = JSON.parse(read('package.json')) as { engines: { node: string }; scripts: Record<string, string> };
  assert.strictEqual(full.engines.node, '^24.22.1 || >=26.12.1');
  assert.ok(full.scripts.start.includes('--max-old-space-size=256'));
  assert.ok(fs.existsSync(path.join(ROOT, 'knip.production.json')));
  assert.ok(fs.existsSync(path.join(ROOT, '.nvmrc')));
  assert.ok(read('eslint.config.mjs').includes('mts'));
  assert.ok(full.scripts['lint:eslint'].includes('max-old-space-size'));
  const dep = read('.github/dependabot.yml');
  assert.ok(dep.includes('groups:') && dep.includes('semver-major'));
  assert.ok(fs.existsSync(path.join(ROOT, 'node_modules/undici/package.json')), 'undici installed');
});

check('B15-L5 gzip path: validators, no sourcemaps', () => {
  const server = read('server.ts');
  assert.ok(server.includes('distNotModified') && server.includes('distFileEtag'));
  assert.ok(!server.includes("'.map': 'application/json'"));
});

// --- Pass-3 F8 (C15/C24/C25/C30) ---
check('C25-H1 Node 24.22.1 pinned everywhere; engines intersection; lock guard', () => {
  assert.strictEqual(read('.nvmrc').trim(), '24.22.1');
  assert.strictEqual((renderYaml.match(/value: "24\.22\.1"/g) ?? []).length, 2, 'both Render services pin 24.22.1');
  assert.ok(!renderYaml.includes('value: "22"'), 'no Node 22 pin left in render.yaml');
  assert.strictEqual((ci.match(/node-version: '24\.22\.1'/g) ?? []).length, 2, 'both CI jobs pin 24.22.1');
  assert.ok(!ci.includes("node-version: '22'"));
  const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, { engines?: { node?: string }; dependencies?: Record<string, string> }> };
  assert.strictEqual(lock.packages['']?.engines?.node, '^24.22.1 || >=26.12.1', 'lock root engines match package.json');
  for (const [k, v] of Object.entries(pkg.dependencies)) {
    assert.strictEqual(lock.packages['']?.dependencies?.[k], v, `lock root spec drift for ${k}`);
  }
  const out = execFileSync('node', ['scripts/check-node-engines.mjs'], { cwd: ROOT, encoding: 'utf-8' });
  assert.ok(out.includes('24.22.1 satisfies'), out);
  assert.ok(read('.npmrc').includes('engine-strict=true'), 'engine-strict must stay (do not silence EBADENGINE)');
});

check('C15-M3 autoDeployTrigger checksPass on both services', () => {
  assert.strictEqual((renderYaml.match(/^ {4}autoDeployTrigger: checksPass$/gm) ?? []).length, 2);
  assert.ok(!/^ {4}autoDeploy: true$/m.test(renderYaml), 'comment-only CI gate must not return');
});

check('C15-M1/L1/L2/L3/L7 precache closure, byte guard, SW race, shortcut, Range', () => {
  for (const p of ['assets/entry-*.js', 'assets/vendor-*.js', 'assets/rolldown-runtime-*.js',
    // Shared chunk the entry actually imports (was useModalKeyboard
    // before the bundler re-chunked; check-precache.mjs is the
    // closure gate if this name drifts again).
    'assets/createLucideIcon-*.js', "entryFileNames: 'assets/entry-[hash].js'", 'Buffer.byteLength']) {
    assert.ok(vite.includes(p), `vite.config missing ${p}`);
  }
  assert.ok(!vite.includes("'assets/index-*.{js,css}'"), 'lazy index chunks must not be precached');
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/check-precache.mjs')));
  assert.ok(ci.includes('node scripts/check-precache.mjs'));
  const app = read('src/App.tsx');
  assert.ok(app.includes('__nexusUpdateSW') && app.includes("params.get('new')"), 'SW race + ?new=1 shortcut handled');
  assert.ok(read('server.ts').includes('req.headers.range'), 'gzip path falls through on Range');
  assert.strictEqual(pkg.scripts.dev, 'NODE_ENV=development tsx server.ts', 'C15-M5 dev must not serve stale dist');
});

check('C24-H1/H2/M5/M6/M8 CI artifacts, shards, clean-tree smoke, SHA pins, aggregator', () => {
  assert.ok(ci.includes('if: ${{ !cancelled() }}'), 'artifact upload must survive timeout-cancel');
  assert.ok(ci.includes('retention-days: 14'));
  assert.ok(ci.includes('timeout-minutes: 40'));
  assert.ok(ci.includes('--shard=${{ matrix.shard }}/6'));
  assert.ok(ci.includes('rm -rf dist dist-server'), 'per-role builds in clean trees');
  assert.ok(ci.includes('curl -fsS --max-time 5'), 'boot curls bounded');
  assert.ok(ci.includes('test "$dst_count" = "633"'), 'skills copy count pinned');
  assert.ok(!/@v4\b/.test(ci), 'actions SHA-pinned, no mutable tags');
  assert.ok(ci.includes('ci-ok:') && ci.includes('needs: [lint-build, test]'), 'aggregator job');
  // Owner order: exact failing lines in the job summary — gating
  // steps via scripts/ci-run.sh, test detail via the runner.
  assert.ok(ci.includes('scripts/ci-run.sh'), 'gating steps wrapped for job summary');
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/ci-run.sh')), 'ci-run.sh present');
  assert.ok(read('scripts/ci-run.sh').includes('GITHUB_STEP_SUMMARY'), 'ci-run writes summary');
  assert.ok(runner.includes('GITHUB_STEP_SUMMARY'), 'runner writes exact failed-file detail to summary');
  // knip steps gate (ratchet in package.json), audit/eslint dated.
  assert.ok(!/run: npm run knip\n\s+continue-on-error/.test(ci), 'knip must gate');
  assert.ok(!/run: npm run knip:prod\n\s+continue-on-error/.test(ci), 'knip:prod must gate');
  assert.ok(pkg.scripts.knip.includes('--max-issues'), 'knip ratchet baseline');
  assert.ok(pkg.scripts['knip:prod'].includes('--max-issues'), 'knip:prod ratchet baseline');
  assert.ok(ci.includes('2027-01-14'), 'advisory deferrals carry an expiry');
});

check('C24-M1/M2/M3/L1/L3/L6 runner floors, signals, scrub, argv, skip, bytes', () => {
  for (const p of ['328]', 'currentKillGroup', "process.on(sig", 'test-timings.json',
    'FREE_TIER_WORKER_HOURS_DAY', 'NEXUS_WORKER_BOOTSTRAPPED', "testEnv.NODE_ENV = 'test'",
    "testEnv.PORT = ''", 'dupArgs', 'outputBytes', 'NODE_V8_COVERAGE', '.started',
    "child.on('exit'"]) {
    assert.ok(runner.includes(p), `runner missing ${p}`);
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/test-timings.json')));
  const timings = JSON.parse(read('scripts/test-timings.json')) as { files: Record<string, number> };
  for (const f of Object.keys(timings.files)) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), `timing weight for missing file ${f}`);
  }
});

check('C25-M1/M2/L5 seq gate in enable path, explicit tsc, exact pins', () => {
  const cfg = read('server/mcp/configRoutes.ts');
  assert.ok(cfg.includes('sequentialThinkingDefaultEnabled'));
  assert.ok(cfg.includes("if (id === 'sequential-thinking') return sequentialThinkingDefaultEnabled();"));
  assert.ok(pkg.scripts.lint.includes('@typescript/native/bin/tsc'), 'lint uses explicit TS7 bin');
  const ver = execFileSync(path.join(ROOT, 'node_modules/.bin/tsc'), ['--version'], { encoding: 'utf-8' });
  assert.ok(/Version 7\./.test(ver), `.bin/tsc must be TS7, got ${ver.trim()}`);
  for (const d of ['@modelcontextprotocol/server-sequential-thinking', '@supabase/mcp-server-supabase',
    '@upstash/context7-mcp', 'firebase', '@google/genai', 'tsx']) {
    assert.ok(!pkg.dependencies[d]?.startsWith('^'), `${d} must be exact-pinned, got ${pkg.dependencies[d]}`);
  }
});

check('C30-M1/M2/L1/L2/L3/L5 guards, dead modules, aliases, seams', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'server/agent/guards.ts')));
  assert.ok(fs.existsSync(path.join(ROOT, 'src/lib/guards.ts')));
  assert.ok(read('src/lib/share.ts').includes('DEAD / REFERENCE-ONLY'));
  assert.ok(read('knip.production.json').includes('src/lib/share.ts'));
  assert.ok(!envExample.includes('OCR_CLI_PATH='), 'dead-module env dropped');
  assert.ok(!renderYaml.includes('- key: OCR_CLI_PATH'));
  const llm = read('server/agent/llmClient.ts');
  assert.ok(!llm.includes('export const CODING_MODEL_CHAIN'), 'alias exports deleted');
  // Duplicate-helper ratchet (C30-M2/C24-M7): counts measured
  // 2026-12-14 after guards migration; they may only shrink.
  const counts: Record<string, number> = { isRecord: 0, errorMessage: 0, isPathInside: 0, isPathInsideDir: 0 };
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (!['__tests__', 'skills', 'scaffold', 'templates'].includes(e.name)) walk(rel);
      } else if (/\.(ts|tsx)$/.test(e.name)) {
        // C24-M7: strip comments before text matching so a pin
        // cannot pass on a comment/dead mention.
        const src = read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        for (const name of Object.keys(counts)) {
          counts[name] = (counts[name] ?? 0) + (src.match(new RegExp(`function ${name}\\b`, 'g')) ?? []).length;
        }
      }
    }
  };
  walk('server'); walk('src');
  const serverTs = read('server.ts');
  counts.isPathInside = (counts.isPathInside ?? 0) + (serverTs.match(/function isPathInside\b/g) ?? []).length;
  assert.ok((counts.isRecord ?? 0) <= 53, `isRecord copies grew: ${String(counts.isRecord)}`);
  assert.ok((counts.errorMessage ?? 0) <= 10, `errorMessage copies grew: ${String(counts.errorMessage)}`);
  assert.ok((counts.isPathInside ?? 0) <= 3, `isPathInside copies grew: ${String(counts.isPathInside)}`);
  assert.ok((counts.isPathInsideDir ?? 0) <= 1, `isPathInsideDir copies grew: ${String(counts.isPathInsideDir)}`);
});

check('C30-L6 muse-ember expiry deadlines stay in sync across encodings', () => {
  // Client cannot import server code, so the deadline exists in
  // modelChain (server), secretsManager (client) and freeAi
  // (date-only, conservative). Pin them to the same instant window
  // so they cannot drift apart silently.
  const server = /'meta\/muse-ember-1\.1:free': Date\.UTC\((\d+), (\d+), (\d+), (\d+)/.exec(read('server/agent/modelChain.ts'));
  const client = /MUSE_EMBER_FREE_EXPIRY_MS = Date\.UTC\((\d+), (\d+), (\d+), (\d+)/.exec(read('src/lib/secretsManager.ts'));
  assert.ok(server && client, 'both muse-ember deadlines present');
  assert.deepStrictEqual(client.slice(1), server.slice(1), 'client/server muse-ember deadlines must match');
  assert.ok(read('server/agent/freeAi.ts').includes("'muse-ember-1.1': '2026-12-15'"), 'freeAi date-only expiry pinned');
});

if (failures > 0) {
  console.error(`test-pass1-f8-config: ${String(failures)} check(s) failed`);
  process.exit(1);
}
console.log('test-pass1-f8-config: all checks passed');
