// R2 Pass 3 slice 29 (test hygiene) — regression pins for the four
// findings fixed in this slice. The runtime behaviour is pinned by
// checks inside each affected file; this file pins the structural
// properties whose regression is silent (a test writing the real
// data/ store, a soft-skip gate coming back, a random child-server
// port with no collision handling):
//
//   M1  test-r2p2-s02-parallel-build / test-r2p2-s18-voice-fixes
//       chdir to a tmp dir BEFORE importing modules that pin
//       data/key-state.json from process.cwd() at import time.
//   L1  test-pool-failure-surfacing / test-provider-failure-isolation
//       carry no SPEC-ONLY / pending soft-skip machinery — the F11/F12
//       behaviours landed, so a regression must fail, not pend.
//   L2  the five child-server tests pick an OS-assigned free port via
//       listen(0), never a random port; r2p2-s22 also proves the
//       seeded owner pairing answers (stale-server guard).
//   L3  test-provider-failure-isolation runs in a tmp cwd — no
//       chdir(REPO_ROOT), no backup/restore of real data files, no
//       pre-existence asserts that fail on a real dev checkout.
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s29-test-hygiene.ts
// Exit 0 on pass, non-zero on failure. Read-only: no production
// imports, no file writes.
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (name: string): string => fs.readFileSync(path.join(HERE, name), 'utf-8');

const failures: string[] = [];
let checks = 0;
function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Assert `before` occurs in `src` strictly before `after`. */
function assertOrder(src: string, before: string, after: string, label: string): void {
  const b = src.indexOf(before);
  const a = src.indexOf(after);
  assert.ok(b !== -1, `${label}: missing ${JSON.stringify(before)}`);
  assert.ok(a !== -1, `${label}: missing ${JSON.stringify(after)}`);
  assert.ok(b < a, `${label}: ${JSON.stringify(before)} must come before ${JSON.stringify(after)}`);
}

check('M1: s02 chdirs to tmp before importing parallelBuild/keyState', () => {
  const src = read('test-r2p2-s02-parallel-build.ts');
  assertOrder(src, 'process.chdir(ISOLATED_CWD)', "await import('../parallelBuild.ts')", 's02');
  assertOrder(src, 'process.chdir(ISOLATED_CWD)', "await import('../keyState.ts')", 's02');
});

check('M1: s18 chdirs to tmp before importing voiceTts (no static value import)', () => {
  const src = read('test-r2p2-s18-voice-fixes.ts');
  assert.ok(!/^import \{ speakText/m.test(src), 's18 must not statically import speakText (keyState pins cwd at import)');
  assertOrder(src, 'process.chdir(ISOLATED_CWD)', "await import('../voiceTts.ts')", 's18');
  assert.ok(!src.includes('no file writes'), 's18 header must not claim no file writes');
});

for (const file of ['test-pool-failure-surfacing.ts', 'test-provider-failure-isolation.ts']) {
  check(`L1: ${file} has no SPEC-ONLY pending machinery`, () => {
    const src = read(file);
    assert.ok(!src.includes('specCheck'), `${file} still defines/uses specCheck`);
    assert.ok(!src.includes('SPEC-ONLY'), `${file} still carries SPEC-ONLY gates`);
    assert.ok(!/\bpending\b/i.test(src), `${file} still carries pending soft-skip state`);
  });
}

check('L3: provider isolation runs in tmp cwd, no real-data backup/restore', () => {
  const src = read('test-provider-failure-isolation.ts');
  assert.ok(!src.includes('process.chdir(REPO_ROOT)'), 'must not chdir to the real repo root');
  assert.ok(!src.includes('dataBackup'), 'backup/restore of real data files must be gone');
  assert.ok(!src.includes('must not pre-exist'), 'pre-existence asserts must be gone');
  assertOrder(src, 'process.chdir(TMP_CWD)', "await import('../../router/index.ts')", 'provider-isolation');
});

const PORT_FILES = [
  'test-r2p2-s22-server-entry.ts',
  'test-models-ratelimit.ts',
  'test-testkey-ratelimit.ts',
  'test-r2-shell-closure.ts',
  'test-r3-precompile.ts',
];
for (const file of PORT_FILES) {
  check(`L2: ${file} uses an OS-assigned free port, never a random one`, () => {
    const src = read(file);
    assert.ok(!/Math\.random\(\)\s*\*\s*(?:1000|16000)/.test(src), `${file} still picks a random port`);
    assert.ok(src.includes('listen(0'), `${file} must probe a free port via listen(0)`);
  });
}

check('L2: models/testkey boot failure cannot exit 0 silently; testkey limiter checks are hard', () => {
  for (const file of ['test-models-ratelimit.ts', 'test-testkey-ratelimit.ts']) {
    const src = read(file);
    assert.ok(!src.includes('if (!booted) return;'), `${file} early-returns on boot failure, skipping the failure summary`);
  }
  const testkey = read('test-testkey-ratelimit.ts');
  assert.ok(!testkey.includes('specCheck'), 'testkey still soft-skips limiter checks');
  assert.ok(!/\bpending\b/i.test(testkey), 'testkey still carries pending soft-skip state');
});

check('L2: r2p2-s22 boot gate proves the seeded owner pairing answers', () => {
  const src = read('test-r2p2-s22-server-entry.ts');
  assert.ok(src.includes('/api/auth/me'), 'r2p2-s22 must probe /api/auth/me after boot');
  assert.ok(src.includes('isOwner'), 'r2p2-s22 must assert the seeded owner is recognised');
});

if (failures.length > 0) {
  console.error(`\ntest-r2p3-s29-test-hygiene: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
}
console.log(`\ntest-r2p3-s29-test-hygiene: ${String(checks)}/${String(checks)} checks passed`);
