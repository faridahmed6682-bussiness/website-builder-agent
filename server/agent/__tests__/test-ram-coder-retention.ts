/**
 * RAM Wave2 S11 — coder retention drop-at-merge.
 *
 * Pins:
 *  1. rawPreviewOf returns an exact 500-char copy (surrogate-boundary
 *     safe), so partResults never retains a whole coder output via a
 *     V8 sliced string.
 *  2. After merge, only diagnosis + preview are retained: the retry
 *     still gets the truncated diagnosis (asks for ONE file), the
 *     usage ledger still records full estimated tokens, and a
 *     rejected retry still surfaces the first attempt's preview.
 *  3. Retry waves merge before the next wave launches (retry outputs
 *     do not accumulate across waves).
 *  4. previous index.html is read lazily at restore time only.
 *  5. Tar listing validation streams with caps (line/total/member)
 *     and still rejects link members.
 *  6. Heap probe (child, --expose-gc): three merged 8 MB failed
 *     outputs are not retained when wave 4's cap is measured.
 *
 * Repo style: standalone tsx script, node:assert, temp cwd.
 */
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SERVER_AUTH_TOKEN = 'test';
process.env.GITHUB_TOKEN = 'test';
process.env.RENDER_API_KEY = 'test';
process.env.NODE_ENV = 'test';

const TEST_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(TEST_FILE), '..', '..', '..');
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

// Isolate key-state + projects writes in a tmp cwd before importing.
const ISOLATED_CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'ram-retention-home-'));
process.chdir(ISOLATED_CWD);

const pb = await import('../parallelBuild.ts');
const { runParallelCoders, rawPreviewOf } = pb;
const antigravity = await import('../antigravity.ts');
const { validateSnapshotTar, MAX_SNAPSHOT_LISTING_BYTES, MAX_SNAPSHOT_LISTING_LINE_CHARS } = antigravity;
const { newTurnUsage, estimateTokens } = await import('../usage.ts');

type FakeKey = { id: string; provider: 'gemini' | 'groq' | 'openrouter'; name: string; key: string; source: 'env'; cooldownUntil: number; uses: number };
const fakeKey = (id: string, provider: FakeKey['provider'] = 'gemini'): FakeKey =>
  ({ id, provider, name: id, key: `fake-${id}`, source: 'env', cooldownUntil: 0, uses: 0 });
const strictFor = (files: string[], body = '<h1>x</h1>'): string =>
  files.map((f) => `--- FILE: ${f} ---\n${body}\n--- END FILE ---`).join('\n');
const partIndexOf = (user: string): number => {
  const m = /YOUR PART \((\d+) of/.exec(user);
  return m ? Number.parseInt(m[1], 10) - 1 : 0;
};
let sessionSeq = 0;
const nextSession = (tag: string): string => `s11-${tag}-${String(++sessionSeq)}`;
function freshCwd(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ram-retention-'));
  process.chdir(dir);
  return dir;
}

// ------------------------------------------------------------ heap child --
if (process.env.RAM_RETENTION_CHILD === '1') {
  freshCwd();
  const sessionId = nextSession('heap');
  const parts = [0, 1, 2, 3].map((i) => ({ title: `P${String(i)}`, files: [`h${String(i)}.html`] }));
  // ~4M UTF-16 chars ≈ 8 MB heap per failed output, distinct chunks so
  // V8 cannot share/repeat-optimise it away. No file markers/fences.
  const bigText = (seed: number): string => {
    const chunks: string[] = [];
    for (let k = 0; k < 4000; k++) chunks.push(`${'অ'.repeat(1000)}${String(seed)}-${String(k)}\n`);
    return chunks.join('');
  };
  const gc = (globalThis as { gc?: () => void }).gc;
  assert.ok(gc, 'child must run with --expose-gc');
  gc(); gc();
  const baseline = process.memoryUsage().heapUsed;
  const caps = [1, 1, 1, 1, 4];
  let capCalls = 0;
  let heapAtWave4 = 0;
  const callCounts = [0, 0, 0, 0];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('heapk1'), fakeKey('heapk2'), fakeKey('heapk3'), fakeKey('heapk4')],
    spareKeys: [fakeKey('heaps1', 'groq'), fakeKey('heaps2', 'groq'), fakeKey('heaps3', 'groq'), fakeKey('heaps4', 'groq')],
    sessionId, execCtx: { sessionId } as never,
    memoryCapFn: () => {
      capCalls++;
      if (capCalls === 4) {
        gc(); gc();
        heapAtWave4 = process.memoryUsage().heapUsed;
      }
      return caps.shift() ?? 4;
    },
    coderFn: async (o: { user: string }) => {
      const i = partIndexOf(o.user);
      callCounts[i]++;
      return callCounts[i] === 1
        ? { text: bigText(i), model: 'm' }
        : { text: strictFor(parts[i].files), model: 'm' };
    },
  } as never);
  assert.ok(result.parts.every((p) => p.status === 'done'), 'heap child: retries write every part');
  console.log(`RESULT ${JSON.stringify({ baseline, heapAtWave4 })}`);
  process.exit(0);
}

let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  checks++;
  console.log(`ok - ${name}`);
}

// ------------------------------------------------------------------ 1 --
await check('rawPreviewOf is an exact 500-char copy', () => {
  const long = 'x'.repeat(5000);
  assert.strictEqual(rawPreviewOf(long), 'x'.repeat(500));
  assert.strictEqual(rawPreviewOf('short'), 'short');
  assert.strictEqual(rawPreviewOf(''), '');
  // Cut inside a surrogate pair: code-unit exact, like slice(0, 500).
  const boundary = `${'a'.repeat(499)}😀${'b'.repeat(100)}`;
  assert.strictEqual(rawPreviewOf(boundary), boundary.slice(0, 500));
  assert.strictEqual(rawPreviewOf(boundary).length, 500);
});

// ------------------------------------------------------------------ 2 --
await check('drop-at-merge: retry diagnosis, ledger tokens and preview survive without full text', async () => {
  freshCwd();
  const sessionId = nextSession('drop');
  const parts = [
    { title: 'A', files: ['a1.html', 'a2.html'] },
    { title: 'B', files: ['b1.html'] },
  ];
  // A: truncated (file block never closed). B: unparseable prose.
  const firstA = `--- FILE: a1.html ---\n${'<p>alpha</p>\n'.repeat(400)}`;
  const firstB = `sorry, here is some prose instead\n${'lorem ipsum dolor sit amet\n'.repeat(400)}`;
  const retryPrompts: string[] = [];
  const callCounts = [0, 0];
  const ledger = newTurnUsage(sessionId);
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('dropk1'), fakeKey('dropk2')],
    spareKeys: [fakeKey('drops1', 'groq'), fakeKey('drops2', 'groq')],
    sessionId, execCtx: { sessionId } as never,
    usageLedger: ledger,
    coderFn: async (o: { user: string }) => {
      const i = partIndexOf(o.user);
      callCounts[i]++;
      if (o.user.includes('Your previous attempt')) {
        retryPrompts[i] = o.user;
        return { text: strictFor(parts[i].files), model: 'm' };
      }
      return { text: i === 0 ? firstA : firstB, model: 'm' };
    },
  } as never);
  assert.ok(result.parts.every((p) => p.status === 'done' && p.retried), 'both parts recover on retry');
  // Truncated diagnosis was retained: retry A asks for ONE file only.
  assert.ok(retryPrompts[0].includes('- a1.html'), 'retry A asks for a1.html');
  assert.ok(!retryPrompts[0].includes('- a2.html'), 'truncated retry A must not re-ask for a2.html');
  assert.ok(retryPrompts[0].includes('truncated'), 'retry A hint names the truncation');
  // Ledger reuses merge-time estimates: full first-attempt tokens are
  // recorded even though the texts were dropped at merge.
  const firstSteps = ledger.steps.filter((st) => st.note?.includes('parallel coder') && !st.note.includes('(retry)'));
  assert.strictEqual(firstSteps.length, 2, 'two first-attempt ledger steps');
  assert.strictEqual(firstSteps[0].completionTokens, estimateTokens(firstA), 'ledger A completion = full-text estimate');
  assert.strictEqual(firstSteps[1].completionTokens, estimateTokens(firstB), 'ledger B completion = full-text estimate');
  assert.ok(firstSteps.every((st) => st.estimated), 'no provider usage => estimated');
});

await check('rejected retry surfaces first attempt preview + reason from retained state', async () => {
  freshCwd();
  const sessionId = nextSession('rej');
  const parts = [{ title: 'A', files: ['ra.html'] }, { title: 'B', files: ['rb.html'] }];
  const first = `no usable blocks here\n${'filler line of prose\n'.repeat(200)}`;
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('rejk1'), fakeKey('rejk2')],
    spareKeys: [fakeKey('rejs1', 'groq'), fakeKey('rejs2', 'groq')],
    sessionId, execCtx: { sessionId } as never,
    coderFn: async (o: { user: string }) => {
      if (o.user.includes('Your previous attempt')) throw new Error('retry exploded');
      return { text: first, model: 'm' };
    },
  } as never);
  for (const part of result.parts) {
    assert.strictEqual(part.status, 'failed');
    assert.strictEqual(part.rawPreview, first.slice(0, 500), 'rawPreview is the first attempt preview');
    assert.ok(part.failureReason?.includes('first attempt:'), 'first reason preserved');
    assert.ok(part.failureReason?.includes('retry exploded'), 'retry reason preserved');
  }
});

// ------------------------------------------------------------------ 3 --
await check('retry waves merge before the next wave launches', async () => {
  freshCwd();
  const sessionId = nextSession('waves');
  const parts = [0, 1, 2, 3].map((i) => ({ title: `P${String(i)}`, files: [`w${String(i)}.html`] }));
  const caps = [4, 1, 1, 1, 1];
  const prevMergedAtLaunch: boolean[] = [];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('wavek1'), fakeKey('wavek2'), fakeKey('wavek3'), fakeKey('wavek4')],
    spareKeys: [fakeKey('waves1', 'groq'), fakeKey('waves2', 'groq'), fakeKey('waves3', 'groq'), fakeKey('waves4', 'groq')],
    sessionId, execCtx: { sessionId } as never,
    memoryCapFn: () => caps.shift() ?? 1,
    coderFn: async (o: { user: string }) => {
      const i = partIndexOf(o.user);
      if (!o.user.includes('Your previous attempt')) return { text: 'nothing usable', model: 'm' };
      if (i > 0) {
        prevMergedAtLaunch[i] = fs.existsSync(path.join('projects', sessionId, `w${String(i - 1)}.html`));
      }
      return { text: strictFor(parts[i].files), model: 'm' };
    },
  } as never);
  assert.ok(result.parts.every((p) => p.status === 'done'), 'all retry waves write');
  assert.deepStrictEqual(prevMergedAtLaunch.slice(1), [true, true, true],
    'each retry wave launches only after the previous wave merged');
});

// ------------------------------------------------------------------ 4 --
await check('previous index.html is read lazily at restore time', async () => {
  freshCwd();
  const sessionId = nextSession('lazy');
  const sessionDir = path.join('projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const page = (marker: string): string =>
    `<!DOCTYPE html><html><head><title>${marker}</title></head><body><h1>${marker} page content here</h1></body></html>`;
  fs.writeFileSync(path.join(sessionDir, 'index.html'), page('V1-OLD'));
  const parts = [{ title: 'Other', files: ['other.html'] }, { title: 'More', files: ['more.html'] }];
  const result = await runParallelCoders({
    task: 't', architecture: 'a', parts,
    keys: [fakeKey('lazyk1'), fakeKey('lazyk2')],
    spareKeys: [],
    sessionId, execCtx: { sessionId } as never,
    coderFn: async (o: { user: string }) => {
      const i = partIndexOf(o.user);
      // External change DURING the run: a lazy read sees V2, an
      // upfront snapshot would redeploy V1.
      fs.writeFileSync(path.join(sessionDir, 'index.html'), page('V2-NEW'));
      return { text: strictFor(parts[i].files, page(`PART${String(i)}`)), model: 'm' };
    },
  } as never);
  assert.ok((result.deployedHtml ?? '').includes('V2-NEW'),
    `restore must lazily read the current previous index, got: ${String(result.deployedHtml).slice(0, 200)}`);
  assert.ok(!(result.deployedHtml ?? '').includes('V1-OLD'), 'stale upfront snapshot must not be redeployed');
});

// ------------------------------------------------------------------ 5 --
function ustarEntry(name: string, type: string, data: Buffer, linkname = ''): Buffer {
  const header = Buffer.alloc(512, 0);
  const put = (str: string, offset: number, len: number): void => {
    header.write(str.slice(0, len), offset, len, 'utf8');
  };
  put(name, 0, 100);
  put('0000644\0', 100, 8);
  put('0000000\0', 108, 8);
  put('0000000\0', 116, 8);
  put(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12);
  put('00000000000\0', 136, 12);
  header.fill(0x20, 148, 156);
  put(type, 156, 1);
  put(linkname, 157, 100);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}
const tarOf = (entries: Buffer[]): Buffer =>
  Buffer.concat([...entries, Buffer.alloc(1024, 0)]);

await check('tar listing validation streams with caps and still rejects links', async () => {
  const dir = freshCwd();
  assert.ok(MAX_SNAPSHOT_LISTING_BYTES <= 8 * 1024 * 1024, 'listing byte cap is bounded');
  assert.ok(MAX_SNAPSHOT_LISTING_LINE_CHARS <= 64 * 1024, 'listing line cap is bounded');

  const good = path.join(dir, 'good.tar');
  fs.writeFileSync(good, tarOf([
    ustarEntry('a.txt', '0', Buffer.from('aaa')),
    ustarEntry('dir/', '5', Buffer.alloc(0)),
    ustarEntry('dir/b.txt', '0', Buffer.from('bbbb')),
  ]));
  await validateSnapshotTar(good);

  const link = path.join(dir, 'link.tar');
  fs.writeFileSync(link, tarOf([
    ustarEntry('real.txt', '0', Buffer.from('real')),
    ustarEntry('link', '2', Buffer.alloc(0), '/tmp'),
  ]));
  await assert.rejects(validateSnapshotTar(link), /link member/);

  const many = path.join(dir, 'many.tar');
  fs.writeFileSync(many, tarOf(
    Array.from({ length: 20001 }, (_, i) => ustarEntry(`f${String(i)}.txt`, '0', Buffer.alloc(0))),
  ));
  await assert.rejects(validateSnapshotTar(many), /too many members/);

  // GNU longname member whose listing line exceeds the line cap.
  const longName = `${'d'.repeat(70000)}/x.txt`;
  const longTar = path.join(dir, 'long.tar');
  fs.writeFileSync(longTar, tarOf([
    ustarEntry('././@LongLink', 'L', Buffer.from(`${longName}\0`)),
    ustarEntry('x.txt', '0', Buffer.from('x')),
  ]));
  await assert.rejects(validateSnapshotTar(longTar), /listing line too long|listing too large/);

  // Corrupt archive still rejects (non-zero tar exit).
  const corrupt = path.join(dir, 'corrupt.tar');
  fs.writeFileSync(corrupt, Buffer.from('this is not a tar archive at all, just prose bytes'));
  await assert.rejects(validateSnapshotTar(corrupt));
});

// ------------------------------------------------------------------ 6 --
await check('heap probe: merged failed outputs are not retained into the next wave', () => {
  const child = spawnSync(process.execPath, [TSX_CLI, TEST_FILE], {
    env: { ...process.env, RAM_RETENTION_CHILD: '1', NODE_OPTIONS: '--expose-gc' },
    encoding: 'utf8',
    timeout: 180_000,
  });
  assert.strictEqual(child.status, 0, `heap child failed: ${child.stderr?.slice(-2000) ?? ''}`);
  const line = (child.stdout ?? '').split('\n').find((l) => l.startsWith('RESULT '));
  assert.ok(line, `heap child printed no RESULT: ${(child.stdout ?? '').slice(-500)}`);
  const { baseline, heapAtWave4 } = JSON.parse(line.slice('RESULT '.length)) as { baseline: number; heapAtWave4: number };
  const deltaMB = (heapAtWave4 - baseline) / 1048576;
  // Three merged 8 MB outputs retained would add ~24 MB; dropped at
  // merge they add only diagnosis+preview (well under 12 MB slack).
  assert.ok(deltaMB < 12, `retained heap at wave 4 grew ${deltaMB.toFixed(1)} MB — full texts must drop at merge`);
});

console.log(`\ntest-ram-coder-retention: ${String(checks)} checks passed`);
