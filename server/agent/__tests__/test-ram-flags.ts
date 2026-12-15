// RAM Wave2 S03 — runtime flags + two-service render.yaml definition.
//
// Run: npx tsx server/agent/__tests__/test-ram-flags.ts
// Exit 0 on pass, non-zero on failure.
//
// Config-only pins (R07-flags.md + DESIGN-two-service.md):
//   - startCommand heap flags cap old-space at 256 AND semi-space
//     at 8 on BOTH services (A15-H2: scoped to start so the build
//     processes are not heap-capped by a NODE_OPTIONS env var).
//   - MALLOC_ARENA_MAX=2 + MALLOC_TRIM_THRESHOLD_=65536 on both.
//   - No --optimize-for-size anywhere (Node rejects it in
//     NODE_OPTIONS; CPU cost unmeasured on a real turn).
//   - package.json `start`/`start:worker` stay in per-role parity
//     with the render.yaml startCommands (plain node on the
//     esbuild bundles; worker = slim dist-server/worker.js, P07).
//   - Second service website-builder-worker: same build, slim start,
//     healthCheckPath /internal/health, SERVICE_ROLE=worker, and a
//     deliberately minimal env set (no Firebase / key-pool / GitHub).
//   - Secrets/URLs are sync: false with NO value in the repo:
//     WORKER_SHARED_SECRET on both services, plus SERVICE_ROLE and
//     WORKER_URL on the API service (dashboard-set, so a Blueprint
//     sync prompts/preserves instead of resetting them). EVERY
//     secret/URL/ID-shaped env key on either service is sync: false,
//     and `generateValue` appears NOWHERE (it would mint a fresh,
//     different shared secret per service on any (re)creation and
//     desync api<->worker; the dashboard secret must never rotate).
//   - Both services: region oregon, plan free, autoDeployTrigger
//     checksPass (C15-M3 CI gate in the Blueprint),
//     build/start exactly as in the dashboard (reconciled
//     2026-12-13: api Blueprint-managed with SERVICE_ROLE "api" in
//     the dashboard, worker manually created and NOT yet
//     Blueprint-linked).
//   - The manually-created-worker adopt/duplicate warning stays in
//     the yaml comments (sync must adopt the existing service, not
//     create a second one; Auto Sync off before first sync).
//
// The suite is a NEGATIVE CONTROL: it fails on the pre-S03
// render.yaml (single service, no semi-space cap, no MALLOC_*);
// parity/health checks additionally pin what must NOT drift.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

interface EnvEntry {
  key: string;
  value?: string;
  syncFalse: boolean;
}

interface ServiceDef {
  name: string;
  block: string;
  env: Map<string, EnvEntry>;
}

/** Split render.yaml into per-service blocks and parse envVars.
 *  Deliberately a tiny line parser (no YAML dependency): the file's
 *  shape is pinned by this test, so anything unparseable fails. */
function parseServices(yaml: string): ServiceDef[] {
  const lines = yaml.split('\n');
  const starts: number[] = [];
  lines.forEach((line, i) => {
    if (/^ {2}- type: /.test(line)) starts.push(i);
  });
  return starts.map((start, idx) => {
    const end = idx + 1 < starts.length ? starts[idx + 1] : lines.length;
    const blockLines = lines.slice(start, end);
    const nameMatch = /^ {4}name: (\S+)$/m.exec(blockLines.join('\n'));
    assert.ok(nameMatch, `service block at line ${String(start + 1)} has no name`);
    const env = new Map<string, EnvEntry>();
    for (let i = 0; i < blockLines.length; i++) {
      const keyMatch = /^ {6}- key: (\S+)$/.exec(blockLines[i]);
      if (!keyMatch) continue;
      const entry: EnvEntry = { key: keyMatch[1], syncFalse: false };
      // The value/sync line is the next non-comment, non-blank line.
      for (let j = i + 1; j < blockLines.length; j++) {
        const line = blockLines[j];
        if (/^\s*(#.*)?$/.test(line)) continue;
        const valueMatch = /^ {8}value: (.+)$/.exec(line);
        if (valueMatch) entry.value = valueMatch[1].replace(/^"|"$/g, '');
        else if (/^ {8}sync: false$/.test(line)) entry.syncFalse = true;
        else assert.fail(`env ${entry.key}: unexpected line after key: ${JSON.stringify(line)}`);
        break;
      }
      assert.ok(!env.has(entry.key), `duplicate env key ${entry.key} in ${nameMatch[1]}`);
      env.set(entry.key, entry);
    }
    return { name: nameMatch[1], block: blockLines.join('\n'), env };
  });
}

const yaml = await fs.readFile(path.join(REPO_ROOT, 'render.yaml'), 'utf-8');
const readme = await fs.readFile(path.join(REPO_ROOT, 'README.md'), 'utf-8');
const envExample = await fs.readFile(path.join(REPO_ROOT, '.env.example'), 'utf-8');
const testRunner = await fs.readFile(path.join(REPO_ROOT, 'scripts', 'run-all-tests.mts'), 'utf-8');
const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf-8')) as {
  scripts: Record<string, string>;
};
const services = parseServices(yaml);
const api = services.find((s) => s.name === 'website-builder-agent');
const worker = services.find((s) => s.name === 'website-builder-worker');

const NODE_OPTIONS_VALUE = '--max-old-space-size=256 --max-semi-space-size=8';

check('render.yaml defines exactly the api + worker services', () => {
  assert.deepStrictEqual(
    services.map((s) => s.name),
    ['website-builder-agent', 'website-builder-worker'],
  );
  assert.ok(api && worker);
});

check('both services cap old-space 256 + semi-space 8 on startCommand (R07/A15-H2)', () => {
  for (const svc of [api, worker]) {
    assert.ok(svc);
    assert.ok(
      svc.block.includes(`startCommand: node ${NODE_OPTIONS_VALUE} dist-server/`),
      `${svc.name} startCommand must carry exactly "${NODE_OPTIONS_VALUE}"`,
    );
    assert.strictEqual(
      svc.env.get('NODE_OPTIONS'),
      undefined,
      `${svc.name} must not set NODE_OPTIONS env (it would heap-cap the build too)`,
    );
  }
  // test-r2-memory F1 pins the first cap <= 256; keep that true.
  const first = /--max-old-space-size=(\d+)/.exec(yaml);
  assert.ok(first && Number(first[1]) <= 256, 'first old-space cap must stay <= 256');
});

check('both services set MALLOC_ARENA_MAX=2 + MALLOC_TRIM_THRESHOLD_=65536', () => {
  for (const svc of [api, worker]) {
    assert.ok(svc);
    assert.strictEqual(svc.env.get('MALLOC_ARENA_MAX')?.value, '2', `${svc.name} MALLOC_ARENA_MAX`);
    assert.strictEqual(
      svc.env.get('MALLOC_TRIM_THRESHOLD_')?.value,
      '65536',
      `${svc.name} MALLOC_TRIM_THRESHOLD_`,
    );
  }
});

check('no --optimize-for-size in render.yaml config or package.json start', () => {
  // Config lines only: the render.yaml comment explaining why the
  // flag is banned legitimately names it.
  const configLines = yaml.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.ok(
    !configLines.includes('--optimize-for-size'),
    'render.yaml config must not carry --optimize-for-size',
  );
  assert.ok(
    !pkg.scripts.start.includes('--optimize-for-size'),
    'package.json start must not carry --optimize-for-size',
  );
});

check('package.json start parity: api=server.js, worker=worker.js (P07)', () => {
  assert.strictEqual(pkg.scripts.start, 'node --max-old-space-size=256 --max-semi-space-size=8 dist-server/server.js');
  assert.strictEqual(pkg.scripts['start:worker'], 'node --max-old-space-size=256 --max-semi-space-size=8 dist-server/worker.js');
  assert.ok(api && worker);
  // A15-H2: Render startCommands prepend the heap cap to the plain
  // package.json start scripts (local `npm start` stays uncapped).
  assert.ok(
    api.block.includes(`startCommand: node ${NODE_OPTIONS_VALUE} dist-server/server.js`),
    'api startCommand must be heap-capped plain node on server.js',
  );
  assert.ok(
    worker.block.includes(`startCommand: node ${NODE_OPTIONS_VALUE} dist-server/worker.js`),
    'worker startCommand must be heap-capped plain node on worker.js (slim entry)',
  );
  assert.ok(
    !/startCommand:.*dist-server\/server\.js/.test(worker.block),
    'worker must not start the full bundle (P07 regression)',
  );
  // A15-H2/A25-01: reproducible npm ci + per-role build (api builds
  // client+server bundle, worker only its two bundles).
  assert.ok(api.block.includes('buildCommand: npm ci --include=dev && npm run build:api'),
    'api buildCommand must be npm ci + build:api');
  assert.ok(worker.block.includes('buildCommand: npm ci --include=dev && npm run build:worker'),
    'worker buildCommand must be npm ci + build:worker');
  for (const svc of [api, worker]) {
    assert.ok(svc);
    assert.ok(!svc.block.includes('npm install'), `${svc.name} must not use npm install (non-reproducible)`);
    assert.ok(/^ {2}- type: web$/m.test(svc.block), `${svc.name} must be type: web`);
    assert.ok(/^ {4}runtime: node$/m.test(svc.block), `${svc.name} runtime must be node`);
    assert.ok(/^ {4}region: oregon$/m.test(svc.block), `${svc.name} region must be oregon`);
    assert.ok(/^ {4}plan: free$/m.test(svc.block), `${svc.name} plan must be free`);
    assert.ok(/^ {4}autoDeployTrigger: checksPass$/m.test(svc.block), `${svc.name} must gate deploys on CI checks`);
  }
});

check('worker service def: /internal/health + SERVICE_ROLE=worker', () => {
  assert.ok(worker);
  assert.ok(
    worker.block.includes('healthCheckPath: /internal/health'),
    'worker healthCheckPath must be /internal/health',
  );
  assert.strictEqual(worker.env.get('SERVICE_ROLE')?.value, 'worker');
  assert.strictEqual(worker.env.get('NODE_ENV')?.value, 'production');
  assert.strictEqual(worker.env.get('NODE_VERSION')?.value, '24.22.1');
  assert.strictEqual(api?.env.get('NODE_VERSION')?.value, '24.22.1');
  assert.strictEqual(api?.env.get('SERVICE_ROLE')?.value, 'api');
});

check('api service keeps /api/health', () => {
  assert.ok(api);
  assert.ok(api.block.includes('healthCheckPath: /api/health'), 'api healthCheckPath drifted');
  assert.ok(!api.block.includes('healthCheckPath: /internal/health'));
});

check('worker env is minimal (no Firebase / key-pool / GitHub)', () => {
  assert.ok(worker);
  assert.deepStrictEqual([...worker.env.keys()].sort(), [
    'MALLOC_ARENA_MAX',
    'MALLOC_TRIM_THRESHOLD_',
    // Pass4 C1 verify-sandbox kill switch (sync: false, no value —
    // pinned in the next check); not a key/Firebase/GitHub var.
    'NEXUS_VERIFY_SANDBOX',
    'NODE_ENV',
    'NODE_VERSION',
    'SERVICE_ROLE',
    'WORKER_SHARED_SECRET',
    'WORKER_TRUST_PROXY',
  ]);
});

check('secrets/URLs are sync: false with no repo value', () => {
  assert.ok(api && worker);
  // SERVICE_ROLE is value-pinned per role (C24-M5), not a secret.
  for (const [svc, key] of [
    [api, 'WORKER_URL'],
    [api, 'WORKER_SHARED_SECRET'],
    [worker, 'WORKER_SHARED_SECRET'],
    [worker, 'NEXUS_VERIFY_SANDBOX'],
  ] as const) {
    const entry = svc.env.get(key);
    assert.ok(entry, `${svc.name} must declare ${key}`);
    assert.strictEqual(entry.syncFalse, true, `${svc.name} ${key} must be sync: false`);
    assert.strictEqual(entry.value, undefined, `${svc.name} ${key} must not carry a repo value`);
  }
});

check('no generateValue anywhere (would mint/desync the shared secret)', () => {
  // Config lines only: comments explaining the ban name the field.
  const configLines = yaml.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.ok(
    !configLines.includes('generateValue'),
    'render.yaml must not use generateValue — secrets are dashboard-set sync: false',
  );
});

check('every secret/URL/ID-shaped env key is sync: false with no repo value', () => {
  const secretShaped = /(SECRET|TOKEN|PASSWORD|_KEY$|_KEYS$|_URL$|_URL2$|_ID$)/;
  for (const svc of services) {
    for (const entry of svc.env.values()) {
      if (!secretShaped.test(entry.key)) continue;
      assert.strictEqual(
        entry.syncFalse,
        true,
        `${svc.name} ${entry.key} is secret/URL/ID-shaped and must be sync: false`,
      );
      assert.strictEqual(
        entry.value,
        undefined,
        `${svc.name} ${entry.key} must not carry a repo value`,
      );
    }
  }
});

check('manually-created worker adopt/duplicate warning stays documented', () => {
  // The worker exists in the dashboard but is not Blueprint-linked;
  // dropping this warning risks an unreviewed auto-sync creating a
  // duplicate service or desyncing the shared secret.
  for (const marker of [
    'MANUALLY CREATED',
    'DUPLICATE-CREATE RISK',
    'website-builder-worker-de86.onrender.com',
    'Auto Sync',
    'NEVER',
  ]) {
    assert.ok(yaml.includes(marker), `render.yaml must keep the warning marker: ${marker}`);
  }
});

check('AUDIT4 M2: WORKER_TRUST_PROXY declared on worker only, documented everywhere', () => {
  assert.ok(api && worker);
  assert.strictEqual(worker.env.get('WORKER_TRUST_PROXY')?.value, 'render',
    'worker WORKER_TRUST_PROXY must be the literal render value');
  assert.strictEqual(api.env.get('WORKER_TRUST_PROXY'), undefined,
    'WORKER_TRUST_PROXY must never be set on the api service');
  assert.ok(readme.includes('`WORKER_TRUST_PROXY`'), 'README must document WORKER_TRUST_PROXY');
  assert.ok(/^WORKER_TRUST_PROXY=$/m.test(envExample), '.env.example must carry WORKER_TRUST_PROXY (name only)');
});

check('AUDIT4 L2: .env.example carries the split vars (names only, empty values)', () => {
  for (const v of ['SERVICE_ROLE', 'WORKER_URL', 'WORKER_SHARED_SECRET', 'WORKER_TRUST_PROXY']) {
    assert.ok(new RegExp(`^${v}=$`, 'm').test(envExample), `.env.example must carry ${v}= with no value`);
  }
});

check('AUDIT4 M3: test runner pins split vars empty so a local .env cannot refill them', () => {
  for (const v of ['WORKER_URL', 'WORKER_SHARED_SECRET', 'SERVICE_ROLE', 'WORKER_TRUST_PROXY']) {
    assert.ok(testRunner.includes(`testEnv.${v} = '';`),
      `runner must pin ${v} to '' (dotenv does not overwrite existing keys)`);
    assert.ok(!testRunner.includes(`delete testEnv.${v};`),
      `runner must not delete ${v} (dotenv would refill it from .env)`);
  }
});

check('AUDIT4 L3: runner hard-fails when the worker test dir is missing/empty', () => {
  assert.ok(!testRunner.includes('existsSync(WORKER_TESTS_DIR)'),
    'worker test dir must not be existsSync-guarded (silent gate drop)');
  assert.ok(testRunner.includes('workerTestFiles.length === 0'),
    'runner must refuse an empty worker test dir');
});

check('AUDIT4 M1: README §18 matches dashboard reality (worker already created/wired)', () => {
  assert.ok(readme.includes('already exists'), 'README §18 must state the worker already exists');
  assert.ok(readme.includes('Do not create another worker'),
    'README §18 must warn against creating a second worker');
  assert.ok(!readme.includes('Worker service (new)'),
    'README §18 diagram must not call the worker new');
  assert.ok(!readme.includes('**Create the worker**'),
    'README §18 must not prescribe creating the worker');
  assert.ok(!readme.includes('With `WORKER_URL` still unset the API runs exactly as before'),
    'README §18 must not claim WORKER_URL is still unset');
});

if (failures.length > 0) {
  console.error(`ram-flags: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`ram-flags: all ${String(checks)} checks passed`);
