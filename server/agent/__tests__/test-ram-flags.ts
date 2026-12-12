// RAM Wave2 S03 — runtime flags + two-service render.yaml definition.
//
// Run: npx tsx server/agent/__tests__/test-ram-flags.ts
// Exit 0 on pass, non-zero on failure.
//
// Config-only pins (R07-flags.md + DESIGN-two-service.md):
//   - NODE_OPTIONS caps old-space at 256 AND semi-space at 8 on BOTH
//     services (young gen default grows to ~64 MB under churn).
//   - MALLOC_ARENA_MAX=2 + MALLOC_TRIM_THRESHOLD_=65536 on both.
//   - No --optimize-for-size anywhere (Node rejects it in
//     NODE_OPTIONS; CPU cost unmeasured on a real turn).
//   - package.json `start` stays in parity with both render.yaml
//     startCommands (plain node on the esbuild bundle).
//   - Second service website-builder-worker: same build/start,
//     healthCheckPath /internal/health, SERVICE_ROLE=worker, and a
//     deliberately minimal env set (no Firebase / key-pool / GitHub).
//   - Secrets/URLs are sync: false with NO value in the repo:
//     WORKER_SHARED_SECRET on both services, plus SERVICE_ROLE and
//     WORKER_URL on the API service (dashboard-set, so a Blueprint
//     sync prompts/preserves instead of resetting them).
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

check('both services cap old-space 256 + semi-space 8 (R07)', () => {
  for (const svc of [api, worker]) {
    assert.ok(svc);
    assert.strictEqual(
      svc.env.get('NODE_OPTIONS')?.value,
      NODE_OPTIONS_VALUE,
      `${svc.name} NODE_OPTIONS must be exactly "${NODE_OPTIONS_VALUE}"`,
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

check('package.json start parity with both startCommands', () => {
  assert.strictEqual(pkg.scripts.start, 'node dist-server/server.js');
  for (const svc of [api, worker]) {
    assert.ok(svc);
    assert.ok(
      svc.block.includes(`startCommand: ${pkg.scripts.start}`),
      `${svc.name} startCommand must match package.json start`,
    );
    assert.ok(
      svc.block.includes('buildCommand: npm install --include=dev && npm run build'),
      `${svc.name} buildCommand drifted`,
    );
    assert.ok(/^ {2}- type: web$/m.test(svc.block), `${svc.name} must be type: web`);
    assert.ok(/^ {4}runtime: node$/m.test(svc.block), `${svc.name} runtime must be node`);
    assert.ok(/^ {4}plan: free$/m.test(svc.block), `${svc.name} plan must be free`);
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
  assert.strictEqual(worker.env.get('NODE_VERSION')?.value, '22');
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
    'NODE_ENV',
    'NODE_OPTIONS',
    'NODE_VERSION',
    'SERVICE_ROLE',
    'WORKER_SHARED_SECRET',
  ]);
});

check('secrets/URLs are sync: false with no repo value', () => {
  assert.ok(api && worker);
  for (const [svc, key] of [
    [api, 'SERVICE_ROLE'],
    [api, 'WORKER_URL'],
    [api, 'WORKER_SHARED_SECRET'],
    [worker, 'WORKER_SHARED_SECRET'],
  ] as const) {
    const entry = svc.env.get(key);
    assert.ok(entry, `${svc.name} must declare ${key}`);
    assert.strictEqual(entry.syncFalse, true, `${svc.name} ${key} must be sync: false`);
    assert.strictEqual(entry.value, undefined, `${svc.name} ${key} must not carry a repo value`);
  }
});

if (failures.length > 0) {
  console.error(`ram-flags: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`ram-flags: all ${String(checks)} checks passed`);
