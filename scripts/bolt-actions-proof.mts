// Bolt.diy action-model proof tests — stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/bolt-actions-proof.mts
// Proves:
//  1. parseBoltActions parses <boltArtifact>/<boltAction> text (file, shell,
//     start, build, supabase) and skips unknown action types.
//  2. BoltActionParser delivers the same actions when the artifact arrives
//     in small streaming chunks (split tags included).
//  3. normalizeBoltAction maps file->write_to_file, start->preview,
//     build->build_check, shell->unsupported_shell, supabase->unsupported_supabase.
//  4. BoltActionRunner writes file actions into the project dir, refuses
//     traversal escapes, refuses shell (failed + alert, nothing executed),
//     refuses supabase (Firebase is this site's backend), resolves the
//     Live Preview URL for start once index.html exists, and counts files
//     for build.
//  5. The wired `bolt_actions` Nexus tool runs an artifact end-to-end into
//     a session project dir (via executeNexusTool).
//  6. BoltActionParser reports a >1 MB action it drops instead of emitting
//     (onOversize / droppedOversizedActionCount) and keeps an in-flight
//     action whose open tag arrives after >1 MB of prose.
import assert from 'node:assert';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { asNumber, asRecord, asString } from './proof-helpers.ts';
import fs from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// --- Isolation (R2-P3-S29 pattern, same as visual-qa-proof) ----------------
// Server modules pin data/ (keyState, modelChain, usage, chats, ...),
// projects/ and .secrets.json from process.cwd() at import time. Running
// from the repo root made this proof read AND write the checkout's
// accumulated runtime state: prior suite runs share fake keys, so
// data/key-state.json can accumulate counters at a provider's daily
// budget and gate this proof's keys out (the visual-qa / reviewer-gate
// poisoning). Chdir to a fresh tmp dir BEFORE importing any server
// module (and before computing any cwd-relative backup path) so every
// state file starts empty and lands in tmp, never in the repo.
// data/ and projects/ are deliberately NOT linked in — they are the
// state being isolated from.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'bolt-actions-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');

const { parseBoltActions, BoltActionParser, BoltActionRunner, normalizeBoltAction, } = await import('../server/agent/boltActions.ts');
const { executeNexusTool } = await import('../server/agent/nexusTools.ts');


const ARTIFACT = `<boltArtifact title="Test shop">
<boltAction type="file" filePath="index.html"><html><body>hi</body></html></boltAction>
<boltAction type="file" filePath="style.css">body { color: red; }</boltAction>
<boltAction type="shell">npm install left-pad</boltAction>
<boltAction type="start">npm run dev</boltAction>
<boltAction type="build">npm run build</boltAction>
<boltAction type="supabase" operation="migration">create table t (id int);</boltAction>
<boltAction type="teleport">beam me up</boltAction>
</boltArtifact>`;

let passed = 0;
function ok(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log(`PASS  ${name}`);
    })
    .catch((err: unknown) => {
      console.error(`FAIL  ${name}:`, err);
      process.exitCode = 1;
    });
}

async function main(): Promise<void> {
  await ok('1. parseBoltActions: 6 known actions, unknown type skipped', () => {
    const parsed = parseBoltActions(ARTIFACT);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].title, 'Test shop');
    assert.equal(parsed[0].actions.length, 6);
    assert.deepEqual(
      parsed[0].actions.map((a) => a.type),
      ['file', 'file', 'shell', 'start', 'build', 'supabase'],
    );
    const firstAction = parsed[0].actions[0];
    if (firstAction.type !== 'file') assert.fail(`first action must be a file action, got ${firstAction.type}`);
    assert.equal(firstAction.filePath, 'index.html');
    const lastAction = parsed[0].actions[5];
    if (lastAction.type !== 'supabase') assert.fail(`last action must be a supabase action, got ${lastAction.type}`);
    assert.equal(lastAction.operation, 'migration');
    assert.equal(parseBoltActions('no artifact here').length, 0);
  });

  await ok('2. BoltActionParser: same actions from 7-char streaming chunks', () => {
    const seen: string[] = [];
    const parser = new BoltActionParser((action) => seen.push(action.type));
    for (let i = 0; i < ARTIFACT.length; i += 7) {
      parser.parseChunk(ARTIFACT.slice(i, i + 7));
    }
    parser.finish();
    assert.deepEqual(seen, ['file', 'file', 'shell', 'start', 'build', 'supabase']);
  });

  await ok('3. normalizeBoltAction: file/start/build map, shell/supabase unsupported', () => {
    const parsed = parseBoltActions(ARTIFACT)[0].actions;
    const kinds = parsed.map((a) => normalizeBoltAction(a).kind);
    assert.deepEqual(kinds, ['write_file', 'write_file', 'unsupported_shell', 'preview', 'build_check', 'unsupported_supabase']);
    assert.equal(normalizeBoltAction(parsed[0]).tool, 'write_to_file');
    assert.equal(normalizeBoltAction(parsed[2]).tool, null);
    assert.match(normalizeBoltAction(parsed[2]).reason || '', /WebContainer/);
    assert.match(normalizeBoltAction(parsed[5]).reason || '', /Firebase/);
  });

  await ok('4. BoltActionRunner: files written, shell/supabase refused, preview + build work', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'bolt-proof-'));
    try {
      const alerts: { title: string }[] = [];
      const runner = new BoltActionRunner({ projectDir: dir, onAlert: (a) => alerts.push(a) });
      const parsed = parseBoltActions(ARTIFACT)[0].actions;
      // start/build run BEFORE index.html exists: both must fail cleanly.
      const early = await runner.runAll([parsed[3], parsed[4]]);
      assert.equal(early[0].status, 'failed');
      assert.equal(early[1].status, 'failed');
      const states = await runner.runAll(parsed);
      const byType = new Map(states.map((s) => [`${s.action.type}:${'filePath' in s.action ? (s.action.filePath ?? '') : ''}`, s]));
      assert.equal(byType.get('file:index.html')?.status, 'complete');
      assert.equal(await readFile(path.join(dir, 'index.html'), 'utf8'), '<html><body>hi</body></html>');
      assert.equal(byType.get('file:style.css')?.status, 'complete');
      assert.equal(byType.get('shell:')?.status, 'failed');
      assert.match(byType.get('shell:')?.error || '', /not executed/);
      assert.equal(byType.get('supabase:')?.status, 'failed');
      assert.equal(byType.get('start:')?.status, 'complete');
      assert.equal(asString(asRecord(byType.get('start:')?.result).previewUrl), '/projects/index.html');
      assert.equal(byType.get('build:')?.status, 'complete');
      assert.equal(asNumber(asRecord(byType.get('build:')?.result).files), 2);
      assert.ok(alerts.some((a) => a.title === 'Shell action not run'));
      assert.ok(alerts.some((a) => a.title === 'Supabase action not run'));
      // Traversal escape is refused, nothing written outside.
      const evil = await runner.runAll([
        { type: 'file', filePath: '../../evil.txt', content: 'x' },
        { type: 'file', filePath: '/abs.txt', content: 'x' },
      ]);
      assert.equal(evil[0].status, 'failed');
      assert.equal(evil[1].status, 'failed');
      // L4: the traversal target is '../../evil.txt' resolved from the
      // project dir (<tmp>/bolt-proof-XXXX/), i.e. /evil.txt — the old
      // check statted <tmp>/evil.txt, a path the escape could never
      // reach, so it passed even if the runner had written outside.
      const escapeTarget = path.resolve(dir, '..', '..', 'evil.txt');
      await assert.rejects(stat(escapeTarget));
      await assert.rejects(stat(path.join(tmpdir(), 'evil.txt')));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await ok('5. bolt_actions tool: artifact runs end-to-end into a session project', async () => {
    const sessionId = `bolt-proof-${Date.now().toString(36)}`;
    const sessionDir = path.resolve(process.cwd(), 'projects', sessionId);
    try {
      const result = await executeNexusTool(
        'bolt_actions',
        {
          artifact: `<boltArtifact title="Tool test"><boltAction type="file" filePath="index.html"><html><body>tool</body></html></boltAction><boltAction type="start">npm run dev</boltAction></boltArtifact>`,
          sessionId,
        },
        { sessionId },
      );
      assert.equal(result.success, true, JSON.stringify(result));
      assert.equal(await readFile(path.join(sessionDir, 'index.html'), 'utf8'), '<html><body>tool</body></html>');
      assert.match(result.message ?? '', /2 action\(s\), 2 done/);
      const bad = await executeNexusTool('bolt_actions', { artifact: 'nothing here' }, { sessionId });
      assert.match(bad.error || '', /No <boltAction> found/);
    } finally {
      await rm(sessionDir, { recursive: true, force: true });
    }
  });

  // L7 (audit slice 20): a >1 MB action is dropped AND REPORTED (via
  // onOversize / droppedOversizedActionCount) instead of silently lost,
  // and an in-flight action survives a >1 MB prefix before its open tag.
  await ok('6. BoltActionParser: oversize action is dropped + reported, in-flight action survives', () => {
    // (a) One action over the 1 MB cap: dropped, counted, reported, never emitted.
    const oversize: { droppedChars: number }[] = [];
    const seenBig: string[] = [];
    const big = new BoltActionParser((a) => seenBig.push(a.type), (d) => oversize.push(d));
    big.parseChunk('<boltAction type="file" filePath="big.txt">' + 'x'.repeat(1024 * 1024 + 100));
    big.parseChunk('</boltAction>');
    big.finish();
    assert.deepEqual(seenBig, []);
    assert.equal(big.droppedOversizedActionCount, 1);
    assert.equal(oversize.length, 1);
    assert.ok((oversize[0]?.droppedChars ?? 0) > 1024 * 1024);
    // (b) >1 MB of prose with no open tag: cleared, NOT counted, and the
    // next small action still parses.
    const seenSmall: string[] = [];
    const small = new BoltActionParser((a) => seenSmall.push(a.type));
    small.parseChunk('y'.repeat(1024 * 1024 + 100));
    small.parseChunk('<boltAction type="file" filePath="a.txt">hi</boltAction>');
    small.finish();
    assert.deepEqual(seenSmall, ['file']);
    assert.equal(small.droppedOversizedActionCount, 0);
    // (c) An open tag that arrives after >1 MB of prose is kept (tail from
    // the last open tag) and the action is emitted when its close arrives.
    const seenTail: string[] = [];
    const tail = new BoltActionParser((a) => seenTail.push(a.type));
    tail.parseChunk('z'.repeat(1024 * 1024) + '<boltAction type="file" filePath="b.txt">hello');
    tail.parseChunk('</boltAction>');
    tail.finish();
    assert.deepEqual(seenTail, ['file']);
    assert.equal(tail.droppedOversizedActionCount, 0);
  });

  console.log(`\n${String(passed)}/6 bolt-actions proofs passed`);
  if (process.exitCode) console.log('SOME PROOFS FAILED');
}

main().catch((err: unknown) => {
  console.error('FAIL  bolt-actions proof harness:', err);
  process.exit(1);
});
