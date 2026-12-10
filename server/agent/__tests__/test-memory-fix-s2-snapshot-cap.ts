// Memory-fix S2: total cap on Antigravity snapshot string accumulation.
//
//  1. collectSnapshotFiles enforces MAX_SNAPSHOT_TOTAL_BYTES (8 MB) while
//     collecting: a snapshot with 100 x 1 MB files collects at most the
//     cap, sets `truncated`, and counts the skipped files/bytes.
//  2. The per-file 1 MB cap still skips oversized files — but the skip
//     is now counted (truncated set, skippedFiles/skippedBytes include
//     it; R2-P1-S20-L1), so the omission is visible instead of silent.
//  3. End to end through antigravityCoderFn: a 100 x 1 MB snapshot still
//     completes (partial content beats OOM), the returned text carries a
//     visible SNAPSHOT TRUNCATED note, and parseCoderOutput recovers
//     exactly the capped file set.
//  4. A small snapshot is byte-identical in behaviour: no truncation,
//     all files collected.
//
// Run: npx tsx server/agent/__tests__/test-memory-fix-s2-snapshot-cap.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'test-token';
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

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-memfix-s2-'));

const { antigravityCoderFn, collectSnapshotFiles, MAX_SNAPSHOT_TOTAL_BYTES } = await import('../antigravityCoder.ts');
const { parseCoderOutput } = await import('../parallelBuild.ts');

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

const ONE_MB = 1_000_000;

/** Write `count` text files of `bytesPerFile` bytes ('a' * n) into dir. */
async function writeSnapshot(dir: string, count: number, bytesPerFile: number): Promise<string[]> {
  await fs.promises.mkdir(dir, { recursive: true });
  const names: string[] = [];
  const chunk = Buffer.alloc(bytesPerFile, 'a');
  for (let i = 0; i < count; i++) {
    const name = `file-${String(i).padStart(3, '0')}.txt`;
    names.push(name);
    await fs.promises.writeFile(path.join(dir, name), chunk);
  }
  return names;
}

function makeCoder(startTask: (args: { apiKey: string; snapshotDir?: string }) => Promise<never>) {
  const k1 = { id: 'gem-1', provider: 'gemini' as const, name: 'Gem 1', key: 'AIzaFAKE_S2_1', source: 'pool' as const, cooldownUntil: 0, uses: 0, googleSub: 'uid-s2' };
  return antigravityCoderFn({
    googleSub: 'uid-s2',
    listGeminiKeys: () => Promise.resolve([k1]),
    leaseKeyFn: () => Promise.resolve(true),
    releaseKeyFn: () => Promise.resolve(),
    recordFailureFn: () => Promise.resolve(),
    startTask: startTask as never,
  });
}

// ---------------------------------------------------------------------------
// 1. Total cap on collectSnapshotFiles
// ---------------------------------------------------------------------------
console.log('1. collectSnapshotFiles total cap:');

await check('100 x 1 MB files collect at most the 8 MB cap, truncated set, rest counted', async () => {
  const dir = path.join(tmpDir, 'snap-100');
  await writeSnapshot(dir, 100, ONE_MB);
  const collected = await collectSnapshotFiles(dir, dir);
  assert.strictEqual(collected.totalBytes, 8 * ONE_MB, '8 x 1 MB files fit under the 8 MiB cap; a 9th would exceed it');
  assert.ok(collected.totalBytes <= MAX_SNAPSHOT_TOTAL_BYTES);
  assert.strictEqual(collected.files.length, 8);
  assert.strictEqual(collected.truncated, true);
  assert.strictEqual(collected.skippedFiles, 92);
  assert.strictEqual(collected.skippedBytes, 92 * ONE_MB);
  // Deterministic: alphabetically-first files survive the truncation.
  assert.strictEqual(collected.files[0].rel, 'file-000.txt');
  assert.strictEqual(collected.files[7].rel, 'file-007.txt');
  assert.strictEqual(collected.files[0].content.length, ONE_MB);
});

await check('small snapshot collects everything, no truncation', async () => {
  const dir = path.join(tmpDir, 'snap-small');
  await writeSnapshot(dir, 3, 100);
  const collected = await collectSnapshotFiles(dir, dir);
  assert.strictEqual(collected.files.length, 3);
  assert.strictEqual(collected.totalBytes, 300);
  assert.strictEqual(collected.truncated, false);
  assert.strictEqual(collected.skippedFiles, 0);
  assert.strictEqual(collected.skippedBytes, 0);
});

await check('per-file 1 MB cap: oversized file skipped AND counted as truncation (R2-P1-S20-L1)', async () => {
  const dir = path.join(tmpDir, 'snap-oversize');
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, 'big.txt'), Buffer.alloc(ONE_MB + 1, 'a'));
  await fs.promises.writeFile(path.join(dir, 'small.txt'), 'hello');
  const collected = await collectSnapshotFiles(dir, dir);
  assert.deepStrictEqual(collected.files.map((f) => f.rel), ['small.txt']);
  // R2-P1-S20-L1: the old behaviour left a per-file skip invisible
  // (truncated false, skipped 0) — a snapshot missing a >1 MB file
  // was recorded as a success missing a file. It is counted now.
  assert.strictEqual(collected.truncated, true, 'a per-file skip must set truncated');
  assert.strictEqual(collected.skippedFiles, 1);
  assert.strictEqual(collected.skippedBytes, ONE_MB + 1);
});

// ---------------------------------------------------------------------------
// 2. End to end through antigravityCoderFn
// ---------------------------------------------------------------------------
console.log('2. antigravityCoderFn with a capped snapshot:');

await check('100 x 1 MB snapshot still completes, truncation visible, parse recovers the capped set', async () => {
  const allNames: string[] = [];
  for (let i = 0; i < 100; i++) allNames.push(`file-${String(i).padStart(3, '0')}.txt`);

  const coder = makeCoder(async ({ snapshotDir }) => {
    if (!snapshotDir) throw new Error('expected snapshotDir');
    await writeSnapshot(snapshotDir, 100, ONE_MB);
    return {
      interactionId: 'int-s2',
      status: 'completed',
      snapshotDir,
      usage: { total_input_tokens: 10, total_output_tokens: 20, total_tokens: 30, total_cached_tokens: 0 },
    } as never;
  });

  const out = await coder({
    system: 'sys',
    user: 'build dashboard',
    chain: ['gemini-3.8-flash'],
    maxTokens: 4000,
    timeoutMs: 10_000,
  });

  // The turn must SEE the omission (partial content beats OOM, silently
  // dropping files would not).
  assert.ok(out.text.includes('SNAPSHOT TRUNCATED'), 'coder text must carry the truncation note');
  assert.ok(out.text.includes('92 file(s)'), 'note must name the skipped file count');
  assert.ok(out.text.includes('92000000 bytes'), 'note must name the skipped bytes');
  assert.ok(out.text.includes('file-000.txt'), 'first file must be present');
  assert.ok(!out.text.includes('file-099.txt'), 'last file must be omitted, not present');
  // The merge machinery still parses the capped text into real files.
  const parsed = parseCoderOutput(out.text, allNames);
  assert.strictEqual(parsed.size, 8, 'parseCoderOutput must recover exactly the 8 capped files');
  let parsedBytes = 0;
  for (const content of parsed.values()) parsedBytes += Buffer.byteLength(content, 'utf-8');
  assert.strictEqual(parsedBytes, 8 * ONE_MB, 'parsed content must total the 8 collected files, not the ~100 MB snapshot');
});

await check('small snapshot through the coder has no truncation note and parses fully', async () => {
  const coder = makeCoder(async ({ snapshotDir }) => {
    if (!snapshotDir) throw new Error('expected snapshotDir');
    await fs.promises.writeFile(path.join(snapshotDir, 'App.tsx'), 'export default function App() { return null; }', 'utf-8');
    await fs.promises.writeFile(path.join(snapshotDir, 'index.css'), 'body { margin: 0; }', 'utf-8');
    return {
      interactionId: 'int-s2-small',
      status: 'completed',
      snapshotDir,
      usage: { total_input_tokens: 10, total_output_tokens: 20, total_tokens: 30, total_cached_tokens: 0 },
    } as never;
  });

  const out = await coder({
    system: 'sys',
    user: 'build dashboard',
    chain: ['gemini-3.8-flash'],
    maxTokens: 4000,
    timeoutMs: 10_000,
  });

  assert.ok(!out.text.includes('SNAPSHOT TRUNCATED'), 'small snapshots must not carry a truncation note');
  const parsed = parseCoderOutput(out.text, ['App.tsx', 'index.css']);
  assert.strictEqual(parsed.size, 2);
  assert.ok((parsed.get('App.tsx') ?? '').includes('export default function App'));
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
