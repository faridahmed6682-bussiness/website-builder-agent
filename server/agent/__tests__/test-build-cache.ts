// buildCache tests (H43, 2026-12-02) — server/agent/buildCache.ts had
// zero test coverage despite being production code with explicit memory
// bounds (R2 MEMORY F3). Every export is exercised here, in a temp cwd
// (the module resolves data/ from process.cwd() at import time, so the
// import happens AFTER chdir, like the other temp-cwd tests).
//
// Run: npx tsx server/agent/__tests__/test-build-cache.ts
// Exit 0 on pass, non-zero on failure.
//
// Cases:
//   - key stability: trivial rephrasings (case / whitespace / trailing
//     punctuation) hit the same key; a different model or task misses.
//   - round-trip: set then get returns the stored HTML + reply.
//   - oversize HTML (>512 KiB) is refused; oversize reply is truncated
//     to the 64 KiB cap (negative + positive controls).
//   - LRU eviction: the 21st entry evicts the oldest-served entry.
//   - expiry: an entry created >7 days ago returns null on get, and is
//     dropped on load (subprocess check — load happens once per process).
//   - stats: buildCacheStats() counts hits/misses.
//   - no persist-on-hit: a read hit does NOT rewrite the cache file
//     (the R2 MEMORY F3 regression — a hit used to re-serialise the
//     whole cache ~5 s later).

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-build-cache-'));
const ORIGINAL_CWD = process.cwd();
process.chdir(TMP_DIR);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
// Run helper subprocesses through tsx's real CLI entry point, not the
// node_modules/.bin/tsx shim: the shim's bundled chunks live in
// tsx/dist, and a hardlinked node_modules can leave the shim unable to
// resolve them (ERR_MODULE_NOT_FOUND for .bin/package-*.mjs).
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const {
  normalizeBuildPrompt,
  buildCacheKey,
  buildCacheConfigScope,
  buildCacheContextScope,
  buildCacheModelKey,
  buildCacheHtmlIsSelfContained,
  readBuildCacheProjectState,
  isSafeBuildCachePreviewTarget,
  projectFingerprintForPreview,
  projectFingerprintForFiles,
  isCacheHitSafeForProject,
  getBuildCacheEntry,
  recordBuildCacheHit,
  noteBuildCacheGatedOut,
  setBuildCacheEntry,
  buildCacheStats,
  buildCacheTotalBytes,
  flushBuildCache,
  BUILD_CACHE_MAX_ENTRIES,
  BUILD_CACHE_MAX_AGE_MS,
  BUILD_CACHE_AUTO_MAX_AGE_MS,
  BUILD_CACHE_MAX_HTML_BYTES,
  BUILD_CACHE_MAX_REPLY_BYTES,
  BUILD_CACHE_MAX_PROMPT_BYTES,
  BUILD_CACHE_MAX_METADATA_CHARS,
  BUILD_CACHE_MAX_FILE_BYTES,
  BUILD_CACHE_PROJECT_MAX_FILE_BYTES,
  BUILD_CACHE_PROJECT_MAX_FILES,
  BUILD_CACHE_CONTEXT_MAX_BYTES,
} = await import('../buildCache.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

function makeEntry(key: string, overrides: Record<string, unknown> = {}): {
  key: string; prompt: string; model: string; task: string; reply: string;
  html: string; createdAt: number; lastServedAt: number; hits: number;
  soleFileBuild: boolean;
} {
  return {
    key,
    prompt: 'build a tea shop',
    model: 'test-model',
    task: 'coding',
    reply: 'Built your tea shop.',
    html: '<!DOCTYPE html><title>tea</title>',
    createdAt: Date.now(),
    lastServedAt: Date.now(),
    hits: 0,
    // R2-P3-S14-M1: only sole-file builds are cacheable/serveable.
    soleFileBuild: true,
    ...overrides,
  };
}

try {
  await check('normalizeBuildPrompt collapses trivial rephrasings', () => {
    assert.strictEqual(normalizeBuildPrompt('  Build   A Tea Shop! '), 'build a tea shop');
    assert.strictEqual(normalizeBuildPrompt('BUILD A TEA SHOP?'), 'build a tea shop');
    assert.strictEqual(normalizeBuildPrompt('build a tea shop।'), 'build a tea shop');
    assert.notStrictEqual(normalizeBuildPrompt('build a coffee shop'), 'build a tea shop');
  });

  await check('same prompt, different whitespace/case/punctuation hits the same key', () => {
    const a = buildCacheKey('Build a tea shop', 'm1', 'coding');
    const b = buildCacheKey('  build   a tea shop! ', 'm1', 'coding');
    assert.strictEqual(a, b);
  });

  await check('different model or task misses (different key)', () => {
    const base = buildCacheKey('build a tea shop', 'm1', 'coding');
    assert.notStrictEqual(buildCacheKey('build a tea shop', 'm2', 'coding'), base);
    assert.notStrictEqual(buildCacheKey('build a tea shop', 'm1', 'general'), base);
    assert.notStrictEqual(buildCacheKey('build a coffee shop', 'm1', 'coding'), base);
  });

  await check('R2-P1-S14-M1: different owner scope misses; same scope hits the same key', () => {
    const a = buildCacheKey('build a tea shop', 'm1', 'coding', 'owner-a');
    const b = buildCacheKey('build a tea shop', 'm1', 'coding', 'owner-b');
    assert.notStrictEqual(a, b, 'one owner must never serve another owner\'s cached build');
    assert.strictEqual(buildCacheKey('build a tea shop', 'm1', 'coding', 'owner-a'), a);
    assert.notStrictEqual(a, buildCacheKey('build a tea shop', 'm1', 'coding'), 'an unscoped key must differ from a scoped one');
  });

  await check('R2-P1-S14-L7: key version bumped — a pre-roster-change v1 key never hits', () => {
    const v1 = createHash('sha256').update('build-cache-v1\ncoding\nm1\nbuild a tea shop', 'utf-8').digest('hex');
    assert.notStrictEqual(buildCacheKey('build a tea shop', 'm1', 'coding'), v1,
      'v1 entries (built by the old default model) must be orphaned by the v2 bump');
  });

  await check('R2-P1-S14-M1: serve gate — fresh / identical / same-origin serve; foreign project does not', () => {
    const shopBefore = '<!DOCTYPE html><title>shop before</title>';
    const shopAfter = '<!DOCTYPE html><title>shop after login</title>';
    const otherHtml = '<!DOCTYPE html><title>other project</title>';
    // Entry stored when the project was `shopBefore`; the build produced `shopAfter`.
    const entry = makeEntry('gate-key', { html: shopAfter, projectFingerprint: projectFingerprintForPreview(shopBefore) });
    // Fresh session: no preview file yet — nothing to clobber.
    assert.strictEqual(isCacheHitSafeForProject(entry, '', null), true, 'fresh session must serve');
    // Same session, repeat prompt, single-file project: identical
    // preview and nothing else on disk must serve (pre-M2 entry shape).
    assert.strictEqual(isCacheHitSafeForProject(entry, projectFingerprintForPreview(shopAfter), shopAfter, { onlyPreviewPresent: true }), true, 'identical single-file preview must serve');
    // R2-P2-S14-M2: identical preview but other project files exist and
    // no post-build fingerprint to vouch for them — must NOT serve (a
    // foreign React project can share a scaffold index.html).
    assert.strictEqual(isCacheHitSafeForProject(entry, projectFingerprintForPreview(shopAfter), shopAfter), false, 'identical preview with unseen project files must not serve');
    // Project restored to the state the entry was built onto, with
    // index.html as its sole project file.
    assert.strictEqual(isCacheHitSafeForProject(entry, projectFingerprintForPreview(shopBefore), shopBefore, { onlyPreviewPresent: true }), true, 'same-origin sole-file project must serve');
    // R2-P3-S14-M1: same origin fingerprint but other project files
    // present — serving would leave them beside the restored HTML
    // (hybrid project), so it must NOT serve.
    assert.strictEqual(isCacheHitSafeForProject(entry, projectFingerprintForPreview(shopBefore), shopBefore), false, 'same-origin project with other files must not serve');
    // A DIFFERENT project asking the same prompt: must not serve.
    assert.strictEqual(isCacheHitSafeForProject(entry, projectFingerprintForPreview(otherHtml), otherHtml), false,
      'a foreign project must never be served another project\'s build');
    // R2-P3-S14-M1: a pre-fix entry (no soleFileBuild marker — it may
    // be a React shell) never serves, fresh session included.
    const legacy = makeEntry('legacy-key', { html: shopAfter, soleFileBuild: false });
    assert.strictEqual(isCacheHitSafeForProject(legacy, '', null), false, 'non-sole-file legacy entry must not serve a fresh session');
    assert.strictEqual(isCacheHitSafeForProject(legacy, projectFingerprintForPreview(otherHtml), otherHtml), false,
      'legacy entry must not serve a foreign project');
    assert.strictEqual(projectFingerprintForPreview(null), '', 'no preview fingerprints as empty (fresh)');
    assert.notStrictEqual(projectFingerprintForPreview(shopBefore), projectFingerprintForPreview(otherHtml), 'different previews fingerprint differently');
  });

  await check('set then get round-trips the stored build', async () => {
    const key = buildCacheKey('round trip prompt', 'm1', 'coding');
    const before = buildCacheStats();
    assert.strictEqual(await setBuildCacheEntry(makeEntry(key, { prompt: 'round trip prompt' })), true);
    const got = await getBuildCacheEntry(key);
    assert.ok(got, 'expected a hit');
    assert.strictEqual(got.html, '<!DOCTYPE html><title>tea</title>');
    assert.strictEqual(got.reply, 'Built your tea shop.');
    assert.strictEqual(got.hits, 1);
    const after = buildCacheStats();
    assert.strictEqual(after.hits - before.hits, 1, 'one hit must be counted');
    assert.strictEqual(after.misses - before.misses, 0, 'no miss must be counted');
  });

  await check('oversize HTML (>512 KiB) is refused and never stored', async () => {
    const key = buildCacheKey('oversize html prompt', 'm1', 'coding');
    const big = 'x'.repeat(BUILD_CACHE_MAX_HTML_BYTES + 1);
    assert.strictEqual(await setBuildCacheEntry(makeEntry(key, { html: big })), false);
    assert.strictEqual(await getBuildCacheEntry(key), null);
  });

  await check('oversize reply is truncated to the 64 KiB cap, build still cached', async () => {
    const key = buildCacheKey('oversize reply prompt', 'm1', 'coding');
    const longReply = 'y'.repeat(BUILD_CACHE_MAX_REPLY_BYTES + 1000);
    assert.strictEqual(await setBuildCacheEntry(makeEntry(key, { reply: longReply })), true);
    const got = await getBuildCacheEntry(key);
    assert.ok(got, 'expected a hit');
    assert.strictEqual(Buffer.byteLength(got.reply, 'utf-8'), BUILD_CACHE_MAX_REPLY_BYTES);
    assert.ok(got.reply.startsWith('y'.repeat(100)), 'truncation must keep the head of the reply');
  });

  await check('re-setting the same key refreshes the reply and preserves createdAt/hits', async () => {
    const key = buildCacheKey('refresh prompt', 'm1', 'coding');
    const firstCreatedAt = Date.now() - 10000;
    const first = makeEntry(key, { prompt: 'refresh prompt', createdAt: firstCreatedAt });
    assert.strictEqual(await setBuildCacheEntry(first), true);
    await getBuildCacheEntry(key);
    const second = makeEntry(key, { prompt: 'refresh prompt', reply: 'Updated reply.', createdAt: Date.now() });
    assert.strictEqual(await setBuildCacheEntry(second), true);
    const got = await getBuildCacheEntry(key);
    assert.ok(got, 'expected a hit');
    assert.strictEqual(got.reply, 'Updated reply.');
    assert.strictEqual(got.createdAt, firstCreatedAt, 'createdAt must survive a refresh');
    assert.strictEqual(got.hits, 2, 'hits must survive a refresh (1 + this get)');
  });

  await check('21st entry evicts the oldest-served entry (LRU, 20 max)', async () => {
    const keys: string[] = [];
    for (let i = 1; i <= BUILD_CACHE_MAX_ENTRIES; i++) {
      const key = buildCacheKey(`lru prompt ${String(i)}`, 'm1', 'coding');
      keys.push(key);
      assert.strictEqual(await setBuildCacheEntry(makeEntry(key, { prompt: `lru prompt ${String(i)}` })), true);
    }
    assert.strictEqual(buildCacheStats().entries, BUILD_CACHE_MAX_ENTRIES);
    // Serve every entry except the first, so the first is oldest-served.
    const before = buildCacheStats();
    for (const key of keys.slice(1)) {
      assert.ok(await getBuildCacheEntry(key), 'expected a hit while bumping recency');
    }
    const key21 = buildCacheKey('lru prompt 21', 'm1', 'coding');
    assert.strictEqual(await setBuildCacheEntry(makeEntry(key21, { prompt: 'lru prompt 21' })), true);
    assert.strictEqual(buildCacheStats().entries, BUILD_CACHE_MAX_ENTRIES, 'entry count must stay at the cap');
    assert.strictEqual(await getBuildCacheEntry(keys[0]), null, 'oldest-served entry must be evicted');
    assert.ok(await getBuildCacheEntry(key21), 'newest entry must be present');
    const after = buildCacheStats();
    assert.strictEqual(after.hits - before.hits, BUILD_CACHE_MAX_ENTRIES, 'all bump gets + the new-entry get must count as hits');
    assert.strictEqual(after.misses - before.misses, 1, 'only the evicted lookup must count as a miss');
  });

  await check('entry created >7 days ago returns null on get (expiry)', async () => {
    const key = buildCacheKey('expired prompt', 'm1', 'coding');
    const old = Date.now() - BUILD_CACHE_MAX_AGE_MS - 1000;
    assert.strictEqual(await setBuildCacheEntry(makeEntry(key, { prompt: 'expired prompt', createdAt: old })), true);
    assert.strictEqual(await getBuildCacheEntry(key), null, 'expired entry must return null');
    assert.strictEqual(buildCacheStats().entries < BUILD_CACHE_MAX_ENTRIES + 1, true);
  });

  await check('buildCacheTotalBytes tracks stored bytes', async () => {
    const key = buildCacheKey('bytes prompt', 'm1', 'coding');
    const html = '<p>bytes</p>';
    const reply = 'reply-bytes';
    assert.strictEqual(await setBuildCacheEntry(makeEntry(key, { prompt: 'bytes prompt', html, reply })), true);
    assert.ok(buildCacheTotalBytes() >= Buffer.byteLength(html, 'utf-8') + Buffer.byteLength(reply, 'utf-8'),
      'total bytes must at least cover the stored entry');
  });

  await check('read hit does NOT persist the cache file (no re-serialise on hit)', async () => {
    const key = buildCacheKey('no persist prompt', 'm1', 'coding');
    assert.strictEqual(await setBuildCacheEntry(makeEntry(key, { prompt: 'no persist prompt' })), true);
    const cacheFile = path.join(TMP_DIR, 'data', 'build-cache.json');
    // Wait for the set's debounced save (5 s) to land.
    let landed = false;
    for (let i = 0; i < 120; i++) {
      if (await fs.stat(cacheFile).then(() => true).catch(() => false)) { landed = true; break; }
      await sleep(100);
    }
    assert.ok(landed, 'cache file must be written after a set');
    const beforeStat = await fs.stat(cacheFile);
    const beforeContent = await fs.readFile(cacheFile, 'utf-8');
    assert.ok(await getBuildCacheEntry(key), 'expected a hit');
    // A persisting hit would re-serialise ~5 s later; wait past that.
    await sleep(6500);
    const afterStat = await fs.stat(cacheFile);
    assert.strictEqual(afterStat.mtimeMs, beforeStat.mtimeMs, 'a read hit must not rewrite the cache file');
    assert.strictEqual(await fs.readFile(cacheFile, 'utf-8'), beforeContent, 'cache content must be unchanged by a hit');
  });

  await check('S14 F5: flushBuildCache persists a pending set immediately (no 5 s wait)', async () => {
    const key = buildCacheKey('flush prompt', 'm1', 'coding');
    assert.strictEqual(await setBuildCacheEntry(makeEntry(key, { prompt: 'flush prompt' })), true);
    // The set only schedules a debounced save (~5 s out) — flush now.
    await flushBuildCache();
    const cacheFile = path.join(TMP_DIR, 'data', 'build-cache.json');
    const content = await fs.readFile(cacheFile, 'utf-8');
    assert.ok(content.includes(key), 'flushed file must contain the just-set entry');
    assert.ok(content.includes('flush prompt'), 'flushed file must contain the entry prompt');
  });

  await check('R2-P1-S14-M1: set persists projectFingerprint to disk (serve-gate input)', async () => {
    const key = buildCacheKey('fingerprint prompt', 'm1', 'coding');
    const fp = projectFingerprintForPreview('<!DOCTYPE html><title>before</title>');
    assert.strictEqual(await setBuildCacheEntry(makeEntry(key, { prompt: 'fingerprint prompt', projectFingerprint: fp })), true);
    await flushBuildCache();
    const cacheFile = path.join(TMP_DIR, 'data', 'build-cache.json');
    const parsed = JSON.parse(await fs.readFile(cacheFile, 'utf-8')) as Record<string, { projectFingerprint?: unknown }>;
    assert.strictEqual(parsed[key]?.projectFingerprint, fp, 'flushed file must carry the origin fingerprint');
  });

  await check('R2-P1-S14-L3: second persist keeps a parseable .bak of the previous generation, no .tmp left', async () => {
    const flushKey = buildCacheKey('flush prompt', 'm1', 'coding');
    const key = buildCacheKey('bak prompt', 'm1', 'coding');
    assert.strictEqual(await setBuildCacheEntry(makeEntry(key, { prompt: 'bak prompt' })), true);
    await flushBuildCache();
    const cacheFile = path.join(TMP_DIR, 'data', 'build-cache.json');
    const bakFile = `${cacheFile}.bak`;
    const tmpFile = `${cacheFile}.tmp`;
    const bakParsed = JSON.parse(await fs.readFile(bakFile, 'utf-8')) as Record<string, unknown>;
    assert.ok(flushKey in bakParsed, 'the .bak must hold the previous generation (the flush-prompt entry)');
    assert.ok(!(key in bakParsed), 'the .bak must NOT hold the just-persisted generation');
    await assert.rejects(fs.stat(tmpFile), 'no staging .tmp file must remain after a successful persist');
  });

  await check('R2-P1-S14-L6: concurrent flushes serialize — the file parses and holds every set entry', async () => {
    const keys = ['conc prompt 1', 'conc prompt 2', 'conc prompt 3'].map((p) => buildCacheKey(p, 'm1', 'coding'));
    for (let i = 0; i < keys.length; i++) {
      assert.strictEqual(await setBuildCacheEntry(makeEntry(keys[i], { prompt: `conc prompt ${String(i + 1)}` })), true);
    }
    await Promise.all([flushBuildCache(), flushBuildCache(), flushBuildCache()]);
    const cacheFile = path.join(TMP_DIR, 'data', 'build-cache.json');
    const parsed = JSON.parse(await fs.readFile(cacheFile, 'utf-8')) as Record<string, unknown>;
    for (const key of keys) assert.ok(key in parsed, `concurrent flushes must not lose entry ${key}`);
  });

  await check('R2-P2-S14-M1: turn-config scope separates keys; defaults normalise', () => {
    const base = buildCacheConfigScope({});
    assert.strictEqual(buildCacheConfigScope({ mode: 'general', outputFormat: 'auto', multiAgent: true, coderEngine: 'chat', preferredProvider: 'all' }), base,
      'explicit defaults must key like omitted fields');
    for (const cfg of [
      { mode: 'coding' },
      { developerPersona: 'pirate' },
      { customSystemInstruction: 'always dark' },
      { outputFormat: 'json' },
      { multiAgent: false },
      { coderEngine: 'antigravity' },
      { preferredProvider: 'groq' },
    ]) {
      assert.notStrictEqual(buildCacheConfigScope(cfg), base, `config ${JSON.stringify(cfg)} must change the scope`);
      assert.notStrictEqual(
        buildCacheKey('build a tea shop', 'm1', 'coding', 'owner-a', buildCacheConfigScope(cfg)),
        buildCacheKey('build a tea shop', 'm1', 'coding', 'owner-a', base),
        'a config change must miss the old entry');
    }
    // Non-Gemini model ids key distinctly from 'auto' and each other
    // (the orchestrator now passes the selected model for all providers).
    assert.notStrictEqual(buildCacheKey('build a tea shop', 'llama-3.3-70b', 'coding', 'owner-a', base),
      buildCacheKey('build a tea shop', 'auto', 'coding', 'owner-a', base));
    assert.notStrictEqual(buildCacheKey('build a tea shop', 'llama-3.3-70b', 'coding', 'owner-a', base),
      buildCacheKey('build a tea shop', 'qwen-qwq', 'coding', 'owner-a', base));
    // v3 orphans v2 keys (keyed without config).
    const v2 = createHash('sha256').update('build-cache-v2\ncoding\nm1\nowner-a\nbuild a tea shop', 'utf-8').digest('hex');
    assert.notStrictEqual(buildCacheKey('build a tea shop', 'm1', 'coding', 'owner-a', base), v2);
  });

  await check('R2-P2-S14-M2: multi-file fingerprint — src-only is not fresh; post-build state serves', () => {
    const scaffold = '<!DOCTYPE html><div id="root"></div><script type="module" src="/src/main.tsx"></script>';
    const filesA = [
      { path: 'index.html', content: scaffold },
      { path: 'package.json', content: '{"name":"a"}' },
      { path: 'src/App.tsx', content: 'export default function App(){return <h1>A</h1>}' },
    ];
    const filesB = [
      { path: 'index.html', content: scaffold },
      { path: 'package.json', content: '{"name":"a"}' },
      { path: 'src/App.tsx', content: 'export default function App(){return <h1>B</h1>}' },
    ];
    const fpA = projectFingerprintForFiles(filesA);
    const fpB = projectFingerprintForFiles(filesB);
    assert.notStrictEqual(fpA, fpB, 'same scaffold index.html, different App.tsx must fingerprint differently');
    assert.strictEqual(projectFingerprintForFiles(filesA.map((f) => ({ ...f, content: null }))), '', 'no files at all is fresh');
    const srcOnly = projectFingerprintForFiles([
      { path: 'index.html', content: null },
      { path: 'src/App.tsx', content: 'export default function App(){}' },
    ]);
    assert.notStrictEqual(srcOnly, '', 'src/ without index.html is an existing project, not fresh');
    // R2-P3-S14-M1: an entry whose HTML is a React scaffold shell
    // (multi-file build) must NEVER serve — not onto a foreign
    // project, not onto its own post-build state, and above all not
    // into a fresh session, which has no src/ for the shell to load.
    const entry = makeEntry('m2-key', { html: scaffold, projectFingerprint: fpA, projectFingerprintAfter: fpA });
    assert.strictEqual(isCacheHitSafeForProject(entry, fpB, scaffold), false,
      'foreign React project with identical scaffold index.html must not serve');
    assert.strictEqual(isCacheHitSafeForProject(entry, srcOnly, null), false,
      'src-only project must not be treated as fresh');
    assert.strictEqual(isCacheHitSafeForProject(entry, fpA, scaffold), false,
      'a scaffold-shell entry must not serve even its own post-build state');
    assert.strictEqual(isCacheHitSafeForProject(entry, '', null), false,
      'a scaffold-shell entry must not serve a fresh session (blank site)');
    // A sole-file self-contained entry still serves its exact
    // post-build state and a truly fresh session.
    const sole = makeEntry('m2-sole-key', { html: '<!DOCTYPE html><title>sole</title>', projectFingerprint: '', projectFingerprintAfter: fpA });
    assert.strictEqual(isCacheHitSafeForProject(sole, fpA, scaffold), true,
      'sole-file entry must serve its exact post-build state');
    assert.strictEqual(isCacheHitSafeForProject(sole, '', null), true, 'sole-file entry must serve a fresh session');
  });

  await check('R2-P2-S14-L9: peek does not account; record bumps; gated-out counted separately', async () => {
    const key = buildCacheKey('peek prompt', 'm1', 'coding');
    assert.strictEqual(await setBuildCacheEntry(makeEntry(key, { prompt: 'peek prompt' })), true);
    const before = buildCacheStats();
    const peeked = await getBuildCacheEntry(key, { account: false });
    assert.ok(peeked, 'peek must return the entry');
    assert.strictEqual(peeked.hits, 0, 'peek must not bump entry hits');
    assert.strictEqual(buildCacheStats().hits - before.hits, 0, 'peek must not count as a hit');
    noteBuildCacheGatedOut();
    assert.strictEqual(buildCacheStats().gatedOut - before.gatedOut, 1, 'gated-out lookup counted separately');
    assert.strictEqual(buildCacheStats().hits - before.hits, 0, 'gated-out must not count as a hit');
    const recorded = recordBuildCacheHit(key);
    assert.strictEqual(recorded?.hits, 1, 'record bumps entry hits once');
    assert.strictEqual(buildCacheStats().hits - before.hits, 1);
  });

  await check('R2-P2-S14-L3: stored prompt/metadata are capped and counted in total bytes', async () => {
    const key = buildCacheKey('metadata prompt', 'm1', 'coding');
    const beforeBytes = buildCacheTotalBytes();
    assert.strictEqual(await setBuildCacheEntry(makeEntry(key, {
      prompt: 'p'.repeat(BUILD_CACHE_MAX_PROMPT_BYTES + 5000),
      model: 'm'.repeat(BUILD_CACHE_MAX_METADATA_CHARS + 100),
      builtByModel: 'b'.repeat(BUILD_CACHE_MAX_METADATA_CHARS + 100),
      html: '<p>meta</p>',
      reply: 'ok',
    })), true);
    const got = await getBuildCacheEntry(key, { account: false });
    assert.ok(got);
    assert.ok(Buffer.byteLength(got.prompt, 'utf-8') <= BUILD_CACHE_MAX_PROMPT_BYTES, 'stored prompt must be truncated');
    assert.ok(got.model.length <= BUILD_CACHE_MAX_METADATA_CHARS, 'stored model must be capped');
    assert.ok((got.builtByModel ?? '').length <= BUILD_CACHE_MAX_METADATA_CHARS);
    assert.ok(buildCacheTotalBytes() > beforeBytes, 'metadata bytes must count toward the total');
  });

  await check('R2-P2-S14-L4/L7: future timestamps clamp; auto entries expire after 24 h', async () => {
    const futureKey = buildCacheKey('future prompt', 'm1', 'coding');
    assert.strictEqual(await setBuildCacheEntry(makeEntry(futureKey, {
      prompt: 'future prompt',
      createdAt: Date.now() + 365 * 24 * 60 * 60 * 1000,
      lastServedAt: Date.now() + 365 * 24 * 60 * 60 * 1000,
    })), true);
    const future = await getBuildCacheEntry(futureKey, { account: false });
    assert.ok(future, 'future-dated entry must clamp, not vanish');
    assert.ok(future.createdAt <= Date.now(), 'createdAt must clamp to <= now');
    assert.ok(future.lastServedAt <= Date.now(), 'lastServedAt must clamp to <= now');
    const autoKey = buildCacheKey('auto stale prompt', 'auto', 'coding');
    assert.strictEqual(await setBuildCacheEntry(makeEntry(autoKey, {
      prompt: 'auto stale prompt', model: 'auto',
      createdAt: Date.now() - BUILD_CACHE_AUTO_MAX_AGE_MS - 1000,
    })), true);
    assert.strictEqual(await getBuildCacheEntry(autoKey), null, 'auto entry older than 24 h must expire');
    const explicitKey = buildCacheKey('explicit stale prompt', 'm1', 'coding');
    assert.strictEqual(await setBuildCacheEntry(makeEntry(explicitKey, {
      prompt: 'explicit stale prompt', model: 'm1',
      createdAt: Date.now() - BUILD_CACHE_AUTO_MAX_AGE_MS - 1000,
    })), true);
    assert.ok(await getBuildCacheEntry(explicitKey, { account: false }), 'explicit-model entry at 25 h must still serve');
  });

  await check('R2-P2-S14-L5: concurrent flush callers share one flush promise', async () => {
    const key = buildCacheKey('shared flush prompt', 'm1', 'coding');
    assert.strictEqual(await setBuildCacheEntry(makeEntry(key, { prompt: 'shared flush prompt' })), true);
    const a = flushBuildCache();
    const b = flushBuildCache();
    assert.strictEqual(a, b, 'concurrent flushes must join the same promise');
    await a;
    const content = await fs.readFile(path.join(TMP_DIR, 'data', 'build-cache.json'), 'utf-8');
    assert.ok(content.includes(key), 'shared flush must persist the pending entry');
  });

  await check('R2-P2-S14-L1/L2/L8 wiring is present in the orchestrator (source pin)', async () => {
    const src = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'apiOrchestrator.ts'), 'utf-8');
    assert.ok(src.includes('buildCacheModelKey(safeSelectedModel, explicitGeminiModel)'), 'P3-L1: cache model key derives from the admissible selection only');
    assert.ok(src.includes('buildCacheContextScope(['), 'P3-M2: history/memory context digest folded into the key');
    assert.ok(src.includes('readBuildCacheProjectState(cacheSessionDirAbs)'), 'P3-M1: whole-directory project fingerprint');
    assert.ok(src.includes('isSafeBuildCachePreviewTarget(absPreview)'), 'P3-L3: hit write refuses symlinked preview target');
    assert.ok(src.includes('afterState.onlyPreviewPresent'), 'P3-M1: only sole-file post-build projects are stored');
    assert.ok(!src.includes('cacheProjectFiles'), 'P3-M1: fixed 9-file fingerprint list is gone');
    assert.ok(src.includes('buildCacheConfigScope({'), 'M1: turn config folded into the key');
    assert.ok(src.includes('state.unreadable'), 'L1: unreadable project state skips lookup/store');
    assert.ok(src.includes('Hit not served'), 'L2: snapshot/write failure falls through to a real build');
    assert.ok(src.includes('verificationOkForCache'), 'L8: verification-failed builds are not cached');
    assert.ok(src.includes('account: false'), 'L9: hit lookup peeks without accounting');
  });

  await check('R2-P3-S14-M1: whole-directory fingerprint sees unlisted files; bookkeeping is not site state', async () => {
    const mk = async (name: string, files: Record<string, string>): Promise<string> => {
      const dir = path.join(TMP_DIR, name);
      for (const [rel, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
        await fs.writeFile(path.join(dir, rel), content, 'utf-8');
      }
      return dir;
    };
    const shell = '<!DOCTYPE html><div id="root"></div><script type="module" src="/src/main.tsx"></script>';
    const a = await readBuildCacheProjectState(await mk('proj-a', {
      'index.html': shell, 'src/App.tsx': 'A', 'src/components/Navbar.tsx': 'nav-a',
    }));
    const b = await readBuildCacheProjectState(await mk('proj-b', {
      'index.html': shell, 'src/App.tsx': 'A', 'src/components/Navbar.tsx': 'nav-b',
    }));
    assert.strictEqual(a.unreadable, false);
    assert.notStrictEqual(a.fingerprint, b.fingerprint,
      'sessions differing only in src/components/*.tsx must fingerprint differently');
    assert.strictEqual(a.onlyPreviewPresent, false, 'multi-file project is not sole-preview');
    // Only unlisted files, no index.html: an existing project, not fresh.
    const compOnly = await readBuildCacheProjectState(await mk('proj-comp-only', {
      'src/components/Navbar.tsx': 'nav',
    }));
    assert.notStrictEqual(compOnly.fingerprint, '', 'components-only session must not read as fresh');
    assert.strictEqual(compOnly.preview, null);
    // Missing dir is fresh; generated dirs do not enter the fingerprint.
    const missing = await readBuildCacheProjectState(path.join(TMP_DIR, 'proj-missing'));
    assert.deepStrictEqual(
      { fp: missing.fingerprint, unreadable: missing.unreadable, preview: missing.preview },
      { fp: '', unreadable: false, preview: null });
    const withDeps = await readBuildCacheProjectState(await mk('proj-deps', {
      'index.html': '<p>sole</p>', 'node_modules/pkg/index.js': 'x', 'dist/assets/app.js': 'y', '.git/HEAD': 'z',
    }));
    const sole = await readBuildCacheProjectState(await mk('proj-sole', { 'index.html': '<p>sole</p>' }));
    assert.strictEqual(withDeps.fingerprint, sole.fingerprint, 'node_modules/dist/.git must not enter the fingerprint');
    assert.strictEqual(sole.onlyPreviewPresent, true);
    assert.strictEqual(sole.preview, '<p>sole</p>');
    // PLAN.md/tasks.md: in the fingerprint (they shape builds) but
    // not site state a hit must restore.
    const withPlan = await readBuildCacheProjectState(await mk('proj-plan', {
      'index.html': '<p>sole</p>', 'PLAN.md': 'plan', 'tasks.md': 'tasks',
    }));
    assert.strictEqual(withPlan.onlyPreviewPresent, true, 'bookkeeping files must not block sole-file caching');
    assert.notStrictEqual(withPlan.fingerprint, sole.fingerprint, 'plan files must enter the fingerprint');
    const planOnly = await readBuildCacheProjectState(await mk('proj-plan-only', { 'PLAN.md': 'plan' }));
    assert.notStrictEqual(planOnly.fingerprint, '', 'plan-only session is not fresh');
    assert.strictEqual(planOnly.onlyPreviewPresent, false);
  });

  await check('R2-P3-S14-L2: over-cap file / too many files make project state unreadable', async () => {
    const bigDir = path.join(TMP_DIR, 'proj-big');
    await fs.mkdir(bigDir, { recursive: true });
    await fs.writeFile(path.join(bigDir, 'index.html'), '<p>x</p>', 'utf-8');
    await fs.writeFile(path.join(bigDir, 'bundle.js'), 'x'.repeat(BUILD_CACHE_PROJECT_MAX_FILE_BYTES + 1), 'utf-8');
    const big = await readBuildCacheProjectState(bigDir);
    assert.strictEqual(big.unreadable, true, 'a file over the per-file cap must skip the cache, not be read whole');
    const manyDir = path.join(TMP_DIR, 'proj-many');
    await fs.mkdir(manyDir, { recursive: true });
    for (let i = 0; i <= BUILD_CACHE_PROJECT_MAX_FILES; i++) {
      await fs.writeFile(path.join(manyDir, `f${String(i)}.txt`), 'x', 'utf-8');
    }
    const many = await readBuildCacheProjectState(manyDir);
    assert.strictEqual(many.unreadable, true, 'a project over the file-count cap must skip the cache');
  });

  await check('R2-P3-S14-L3: symlinked preview/root refused; other symlinks fingerprinted, never followed', async () => {
    const dir = path.join(TMP_DIR, 'proj-link');
    await fs.mkdir(dir, { recursive: true });
    const outside = path.join(TMP_DIR, 'outside-target.html');
    await fs.symlink(outside, path.join(dir, 'index.html')); // dangling
    const state = await readBuildCacheProjectState(dir);
    assert.strictEqual(state.unreadable, true, 'dangling index.html symlink must not read as fresh');
    assert.strictEqual(await isSafeBuildCachePreviewTarget(path.join(dir, 'index.html')), false,
      'hit write must refuse a symlinked preview target');
    // The outside target must not have been created by any of this.
    await assert.rejects(fs.stat(outside), 'symlink target outside the session must not be created');
    const rootLink = path.join(TMP_DIR, 'proj-root-link');
    await fs.symlink(dir, rootLink);
    assert.strictEqual((await readBuildCacheProjectState(rootLink)).unreadable, true,
      'symlinked session dir must be unreadable');
    assert.strictEqual(await isSafeBuildCachePreviewTarget(path.join(rootLink, 'index.html')), false);
    // A non-preview symlink fingerprints by target and is not followed.
    const dir2 = path.join(TMP_DIR, 'proj-link2');
    await fs.mkdir(dir2, { recursive: true });
    await fs.writeFile(path.join(dir2, 'index.html'), '<p>sole</p>', 'utf-8');
    await fs.symlink('/etc/hostname', path.join(dir2, 'leak.txt'));
    const state2 = await readBuildCacheProjectState(dir2);
    assert.strictEqual(state2.unreadable, false);
    assert.strictEqual(state2.onlyPreviewPresent, false, 'a symlinked extra file is project state beyond the preview');
    const dir3 = path.join(TMP_DIR, 'proj-link3');
    await fs.mkdir(dir3, { recursive: true });
    await fs.writeFile(path.join(dir3, 'index.html'), '<p>sole</p>', 'utf-8');
    await fs.symlink('/etc/passwd', path.join(dir3, 'leak.txt'));
    const state3 = await readBuildCacheProjectState(dir3);
    assert.notStrictEqual(state2.fingerprint, state3.fingerprint, 'different link targets fingerprint differently');
    // Ordinary absent/regular preview targets are safe.
    const dir4 = path.join(TMP_DIR, 'proj-plain');
    assert.strictEqual(await isSafeBuildCachePreviewTarget(path.join(dir4, 'index.html')), true, 'absent dir/file is safe');
    await fs.mkdir(dir4, { recursive: true });
    await fs.writeFile(path.join(dir4, 'index.html'), '<p>x</p>', 'utf-8');
    assert.strictEqual(await isSafeBuildCachePreviewTarget(path.join(dir4, 'index.html')), true, 'regular preview file is safe');
  });

  await check('R2-P3-S14-M1: self-contained check + store boundary refuse shells and multi-file builds', async () => {
    assert.strictEqual(buildCacheHtmlIsSelfContained('<p>hi</p><script>inline()</script>'), true);
    assert.strictEqual(buildCacheHtmlIsSelfContained('<script src="https://cdn.example.com/a.js"></script>'), true);
    assert.strictEqual(buildCacheHtmlIsSelfContained('<link rel="stylesheet" href="//cdn.example.com/a.css">'), true);
    assert.strictEqual(buildCacheHtmlIsSelfContained('<div id="root"></div><script type="module" src="/src/main.tsx"></script>'), false,
      'React shell must not be self-contained');
    assert.strictEqual(buildCacheHtmlIsSelfContained("<script src='main.js'></script>"), false);
    assert.strictEqual(buildCacheHtmlIsSelfContained('<link href="/src/index.css" rel="stylesheet">'), false);
    assert.strictEqual(buildCacheHtmlIsSelfContained('<link rel="icon" href="/favicon.ico">'), true,
      'a missing favicon does not blank the site');
    const shellKey = buildCacheKey('shell prompt', 'm1', 'coding');
    assert.strictEqual(await setBuildCacheEntry(makeEntry(shellKey, {
      prompt: 'shell prompt',
      html: '<div id="root"></div><script type="module" src="/src/main.tsx"></script>',
    })), false, 'a shell build must be refused at the store boundary');
    assert.strictEqual(await getBuildCacheEntry(shellKey, { account: false }), null);
    const multiKey = buildCacheKey('multi prompt', 'm1', 'coding');
    assert.strictEqual(await setBuildCacheEntry(makeEntry(multiKey, {
      prompt: 'multi prompt', soleFileBuild: false,
    })), false, 'a multi-file build must be refused at the store boundary');
    assert.strictEqual(await getBuildCacheEntry(multiKey, { account: false }), null);
  });

  await check('R2-P3-S14-M2: context scope separates history/memory; over-cap context is uncacheable', () => {
    const base = buildCacheContextScope([[], [], 'memory-a', 'lessons', { facts: ['x'] }, '', '', '', [], '', false]);
    assert.ok(base, 'ordinary context must digest');
    assert.strictEqual(buildCacheContextScope([[], [], 'memory-a', 'lessons', { facts: ['x'] }, '', '', '', [], '', false]), base,
      'identical context must digest identically');
    const primed = buildCacheContextScope([
      [{ role: 'user', parts: [{ text: 'my shop is called X, brand colour red' }] }],
      [], 'memory-a', 'lessons', { facts: ['x'] }, '', '', '', [], '', false,
    ]);
    assert.notStrictEqual(primed, base, 'priming history must change the context scope');
    const editedMemory = buildCacheContextScope([[], [], 'memory-b', 'lessons', { facts: ['x'] }, '', '', '', [], '', false]);
    assert.notStrictEqual(editedMemory, base, 'edited owner memory must change the context scope');
    assert.notStrictEqual(
      buildCacheKey('build a shop website', 'm1', 'coding', 'owner-a', `cfg:${String(primed)}`),
      buildCacheKey('build a shop website', 'm1', 'coding', 'owner-a', `cfg:${String(base)}`),
      'a differently-primed repeat prompt must miss the first session\'s entry');
    assert.strictEqual(buildCacheContextScope(['x'.repeat(BUILD_CACHE_CONTEXT_MAX_BYTES + 1)]), null,
      'over-cap context must be uncacheable, never truncated into a colliding digest');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.strictEqual(buildCacheContextScope([circular]), null, 'unserialisable context must be uncacheable');
    // v4 orphans v3 keys (keyed without context, possibly shells).
    const v3 = createHash('sha256').update('build-cache-v3\ncoding\nm1\nowner-a\ncfg\nbuild a shop website', 'utf-8').digest('hex');
    assert.notStrictEqual(buildCacheKey('build a shop website', 'm1', 'coding', 'owner-a', 'cfg'), v3);
  });

  await check('R2-P3-S14-L1: inadmissible selection keys as auto, never as gemini-3.8-flash', () => {
    // Expired non-Gemini selection: safe=null, but the raw-derived
    // explicitGeminiModel collapsed to 'gemini-3.8-flash' before.
    assert.strictEqual(buildCacheModelKey(null, 'gemini-3.8-flash'), 'auto');
    assert.strictEqual(buildCacheModelKey(null, null), 'auto');
    assert.strictEqual(buildCacheModelKey('gemini-3.8-flash', 'gemini-3.8-flash'), 'gemini-3.8-flash',
      'a genuine explicit Gemini selection still keys distinctly');
    assert.strictEqual(buildCacheModelKey('llama-3.3-70b', null), 'llama-3.3-70b');
    assert.notStrictEqual(
      buildCacheKey('build a tea shop', buildCacheModelKey(null, 'gemini-3.8-flash'), 'coding'),
      buildCacheKey('build a tea shop', 'gemini-3.8-flash', 'coding'),
      'expired-selection builds must not collide with explicit-3.8 entries');
  });

  await check('expired entry is dropped on load, fresh entry survives (fresh process)', async () => {
    // Let any pending debounced save from the checks above flush first,
    // or it would overwrite the fixture file below.
    await sleep(6000);
    const now = Date.now();
    const fixture = {
      'expired-key': makeEntry('expired-key', { createdAt: now - BUILD_CACHE_MAX_AGE_MS - 1000 }),
      'fresh-key': makeEntry('fresh-key', { createdAt: now, html: '<p>fresh</p>' }),
      // R2-P3-S14-M1: pre-fix multi-file row and a shell row must
      // both drop on load, never serve.
      'multi-key': makeEntry('multi-key', { createdAt: now, html: '<p>multi</p>', soleFileBuild: false }),
      'shell-key': makeEntry('shell-key', { createdAt: now, html: '<div id="root"></div><script type="module" src="/src/main.tsx"></script>' }),
    };
    const cacheFile = path.join(TMP_DIR, 'data', 'build-cache.json');
    await fs.writeFile(cacheFile, JSON.stringify(fixture), 'utf-8');
    const helper = path.join(TMP_DIR, 'load-check.mts');
    await fs.writeFile(helper, [
      `import { getBuildCacheEntry } from ${JSON.stringify(path.join(REPO_ROOT, 'server', 'agent', 'buildCache.ts'))};`,
      'const expired = await getBuildCacheEntry("expired-key");',
      'const fresh = await getBuildCacheEntry("fresh-key");',
      'const multi = await getBuildCacheEntry("multi-key");',
      'const shell = await getBuildCacheEntry("shell-key");',
      'console.log(JSON.stringify({ expiredNull: expired === null, freshHtml: fresh?.html ?? null, multiNull: multi === null, shellNull: shell === null }));',
      '',
    ].join('\n'), 'utf-8');
    const out = execFileSync(process.execPath, [TSX_CLI, helper], { cwd: TMP_DIR, encoding: 'utf-8', timeout: 60000 });
    const parsed = JSON.parse(out.trim().split('\n').pop() ?? '{}') as { expiredNull?: boolean; freshHtml?: string | null; multiNull?: boolean; shellNull?: boolean };
    assert.strictEqual(parsed.expiredNull, true, `expired entry must be dropped on load, got: ${out}`);
    assert.strictEqual(parsed.freshHtml, '<p>fresh</p>', `fresh entry must survive load, got: ${out}`);
    assert.strictEqual(parsed.multiNull, true, `non-sole-file entry must be dropped on load, got: ${out}`);
    assert.strictEqual(parsed.shellNull, true, `shell entry must be dropped on load, got: ${out}`);
  });

  await check('S14 F2: mismatched entry.key + string createdAt on load — eviction terminates, bad rows dropped (fresh process)', async () => {
    // Let any pending debounced save from the checks above flush first,
    // or it would overwrite the fixture file below.
    await sleep(6000);
    const now = Date.now();
    // 21 entries whose stored `key` field disagrees with their JSON key:
    // the old trimToMaxEntries deleted by victim.key (a no-op here), so
    // the while loop never terminated and the process hung. With the fix
    // the load repairs the key, eviction deletes by map key, and the
    // subprocess exits promptly with the count capped at 20.
    const fixture: Record<string, unknown> = {};
    for (let i = 0; i < 21; i++) {
      fixture[`key-${String(i)}`] = makeEntry('wrong-key-inside', { createdAt: now, html: `<p>${String(i)}</p>` });
    }
    // A string createdAt makes `now - createdAt` NaN, so the old expiry
    // test (`NaN > MAX_AGE` is false) kept the row forever — it must be
    // dropped on load now.
    fixture['string-created'] = makeEntry('string-created', { createdAt: 'yesterday' as unknown as number });
    const cacheFile = path.join(TMP_DIR, 'data', 'build-cache.json');
    await fs.writeFile(cacheFile, JSON.stringify(fixture), 'utf-8');
    const helper = path.join(TMP_DIR, 's14-load-check.mts');
    await fs.writeFile(helper, [
      `import { getBuildCacheEntry, buildCacheStats } from ${JSON.stringify(path.join(REPO_ROOT, 'server', 'agent', 'buildCache.ts'))};`,
      'const newest = await getBuildCacheEntry("key-20");',
      'const badRow = await getBuildCacheEntry("string-created");',
      'console.log(JSON.stringify({ entries: buildCacheStats().entries, newestHtml: newest?.html ?? null, badRowNull: badRow === null }));',
      '',
    ].join('\n'), 'utf-8');
    const out = execFileSync(process.execPath, [TSX_CLI, helper], { cwd: TMP_DIR, encoding: 'utf-8', timeout: 60000 });
    const parsed = JSON.parse(out.trim().split('\n').pop() ?? '{}') as { entries?: number; newestHtml?: string | null; badRowNull?: boolean };
    assert.strictEqual(parsed.entries, BUILD_CACHE_MAX_ENTRIES, `eviction must cap entries at 20, got: ${out}`);
    assert.strictEqual(parsed.newestHtml, '<p>20</p>', `newest entry must survive load, got: ${out}`);
    assert.strictEqual(parsed.badRowNull, true, `string-createdAt row must be dropped on load, got: ${out}`);
  });

  await check('R2-P1-S14-L4: oversize entries dropped on load; lastServedAt/hits coerced (fresh process)', async () => {
    // Flush any pending debounced save first, or it would overwrite
    // the fixture file below.
    await flushBuildCache();
    const now = Date.now();
    const fixture: Record<string, unknown> = {
      'oversize-html-key': makeEntry('oversize-html-key', { createdAt: now, html: 'x'.repeat(BUILD_CACHE_MAX_HTML_BYTES + 1) }),
      'oversize-reply-key': makeEntry('oversize-reply-key', { createdAt: now, reply: 'y'.repeat(BUILD_CACHE_MAX_REPLY_BYTES + 1) }),
      // Corrupt recency fields: lastServedAt a string, hits a string.
      // R2-P1-S14-L5: a legacy stored previewUrl (originating session's
      // path) must be dropped on load, never re-persisted.
      'coerced-key': makeEntry('coerced-key', { createdAt: now, lastServedAt: 'yesterday' as unknown as number, hits: 'many' as unknown as number, previewUrl: '/projects/other-session/index.html' }),
    };
    const cacheFile = path.join(TMP_DIR, 'data', 'build-cache.json');
    await fs.writeFile(cacheFile, JSON.stringify(fixture), 'utf-8');
    const helper = path.join(TMP_DIR, 'l4-load-check.mts');
    await fs.writeFile(helper, [
      `import fs from 'node:fs/promises';`,
      `import path from 'node:path';`,
      `import { getBuildCacheEntry, setBuildCacheEntry, flushBuildCache } from ${JSON.stringify(path.join(REPO_ROOT, 'server', 'agent', 'buildCache.ts'))};`,
      'const oversizeHtml = await getBuildCacheEntry("oversize-html-key");',
      'const oversizeReply = await getBuildCacheEntry("oversize-reply-key");',
      // Trigger a re-persist so the loaded (coerced) rows can be read back from disk.
      'await setBuildCacheEntry({ key: "l4-trigger", prompt: "l4 trigger", model: "m1", task: "coding", reply: "ok", html: "<p>t</p>", createdAt: Date.now(), lastServedAt: Date.now(), hits: 0, soleFileBuild: true });',
      'await flushBuildCache();',
      'const persisted = JSON.parse(await fs.readFile(path.join(process.cwd(), "data", "build-cache.json"), "utf-8"));',
      'const coerced = persisted["coerced-key"];',
      'console.log(JSON.stringify({ oversizeHtmlNull: oversizeHtml === null, oversizeReplyNull: oversizeReply === null, hasOversizeHtml: "oversize-html-key" in persisted, hasOversizeReply: "oversize-reply-key" in persisted, coercedHits: coerced?.hits ?? null, coercedLastServedAt: coerced?.lastServedAt ?? null, coercedCreatedAt: coerced?.createdAt ?? null, coercedHasPreviewUrl: coerced ? ("previewUrl" in coerced) : null }));',
      '',
    ].join('\n'), 'utf-8');
    const out = execFileSync(process.execPath, [TSX_CLI, helper], { cwd: TMP_DIR, encoding: 'utf-8', timeout: 60000 });
    const parsed = JSON.parse(out.trim().split('\n').pop() ?? '{}') as { oversizeHtmlNull?: boolean; oversizeReplyNull?: boolean; hasOversizeHtml?: boolean; hasOversizeReply?: boolean; coercedHits?: number | null; coercedLastServedAt?: number | null; coercedCreatedAt?: number | null; coercedHasPreviewUrl?: boolean | null };
    assert.strictEqual(parsed.oversizeHtmlNull, true, `>512 KiB HTML entry must be dropped on load, got: ${out}`);
    assert.strictEqual(parsed.oversizeReplyNull, true, `>64 KiB reply entry must be dropped on load, got: ${out}`);
    assert.strictEqual(parsed.hasOversizeHtml, false, `oversize HTML entry must not survive a re-persist, got: ${out}`);
    assert.strictEqual(parsed.hasOversizeReply, false, `oversize reply entry must not survive a re-persist, got: ${out}`);
    assert.strictEqual(parsed.coercedHits, 0, `string hits must coerce to 0 on load, got: ${out}`);
    assert.strictEqual(parsed.coercedLastServedAt, parsed.coercedCreatedAt, `string lastServedAt must default to createdAt on load, got: ${out}`);
    assert.strictEqual(parsed.coercedHasPreviewUrl, false, `legacy previewUrl must not survive a re-persist, got: ${out}`);
  });

  await check('R2-P1-S14-L3: corrupt primary falls back to .bak on load (fresh process)', async () => {
    // Flush any pending debounced save first, or it would overwrite
    // the fixture files below.
    await flushBuildCache();
    const now = Date.now();
    const bakFixture = {
      'bak-fresh-key': makeEntry('bak-fresh-key', { createdAt: now, html: '<p>bak</p>' }),
    };
    const cacheFile = path.join(TMP_DIR, 'data', 'build-cache.json');
    await fs.writeFile(cacheFile, '{corrupt json — torn write', 'utf-8');
    await fs.writeFile(`${cacheFile}.bak`, JSON.stringify(bakFixture), 'utf-8');
    const helper = path.join(TMP_DIR, 'l3-bak-check.mts');
    await fs.writeFile(helper, [
      `import { getBuildCacheEntry } from ${JSON.stringify(path.join(REPO_ROOT, 'server', 'agent', 'buildCache.ts'))};`,
      'const fresh = await getBuildCacheEntry("bak-fresh-key");',
      'console.log(JSON.stringify({ freshHtml: fresh?.html ?? null }));',
      '',
    ].join('\n'), 'utf-8');
    const out = execFileSync(process.execPath, [TSX_CLI, helper], { cwd: TMP_DIR, encoding: 'utf-8', timeout: 60000 });
    const parsed = JSON.parse(out.trim().split('\n').pop() ?? '{}') as { freshHtml?: string | null };
    assert.strictEqual(parsed.freshHtml, '<p>bak</p>', `entry from .bak must serve when the primary is corrupt, got: ${out}`);
  });
  await check('R2-P2-S14-L3/L4: load clamps future timestamps, caps metadata, oversize primary falls back to .bak (fresh process)', async () => {
    await flushBuildCache();
    const now = Date.now();
    const fixture: Record<string, unknown> = {
      'future-key': makeEntry('future-key', {
        createdAt: now + 365 * 24 * 60 * 60 * 1000,
        lastServedAt: now + 365 * 24 * 60 * 60 * 1000,
        prompt: 'p'.repeat(BUILD_CACHE_MAX_PROMPT_BYTES + 5000),
        model: 'm'.repeat(BUILD_CACHE_MAX_METADATA_CHARS + 100),
        html: '<p>future</p>',
      }),
    };
    const cacheFile = path.join(TMP_DIR, 'data', 'build-cache.json');
    await fs.writeFile(cacheFile, JSON.stringify(fixture), 'utf-8');
    const helper = path.join(TMP_DIR, 'p2-load-check.mts');
    await fs.writeFile(helper, [
      `import fs from 'node:fs/promises';`,
      `import path from 'node:path';`,
      `import { getBuildCacheEntry, setBuildCacheEntry, flushBuildCache } from ${JSON.stringify(path.join(REPO_ROOT, 'server', 'agent', 'buildCache.ts'))};`,
      'const future = await getBuildCacheEntry("future-key", { account: false });',
      'await setBuildCacheEntry({ key: "p2-trigger", prompt: "t", model: "m1", task: "coding", reply: "ok", html: "<p>t</p>", createdAt: Date.now(), lastServedAt: Date.now(), hits: 0, soleFileBuild: true });',
      'await flushBuildCache();',
      'const persisted = JSON.parse(await fs.readFile(path.join(process.cwd(), "data", "build-cache.json"), "utf-8"));',
      'const row = persisted["future-key"];',
      'console.log(JSON.stringify({ html: future?.html ?? null, createdAt: row?.createdAt ?? null, lastServedAt: row?.lastServedAt ?? null, promptBytes: row ? Buffer.byteLength(row.prompt, "utf-8") : null, modelLen: row?.model?.length ?? null, now: Date.now() }));',
      '',
    ].join('\n'), 'utf-8');
    const out = execFileSync(process.execPath, [TSX_CLI, helper], { cwd: TMP_DIR, encoding: 'utf-8', timeout: 60000 });
    const parsed = JSON.parse(out.trim().split('\n').pop() ?? '{}') as { html?: string | null; createdAt?: number | null; lastServedAt?: number | null; promptBytes?: number | null; modelLen?: number | null; now?: number };
    assert.strictEqual(parsed.html, '<p>future</p>', `future-dated entry must clamp and serve, got: ${out}`);
    assert.ok((parsed.createdAt ?? Infinity) <= (parsed.now ?? 0), 'loaded createdAt must clamp to <= now');
    assert.ok((parsed.lastServedAt ?? Infinity) <= (parsed.now ?? 0), 'loaded lastServedAt must clamp to <= now');
    assert.ok((parsed.promptBytes ?? Infinity) <= BUILD_CACHE_MAX_PROMPT_BYTES, 'loaded prompt must be capped');
    assert.ok((parsed.modelLen ?? Infinity) <= BUILD_CACHE_MAX_METADATA_CHARS, 'loaded model must be capped');
    // Oversize primary: stat-capped before parse, .bak serves instead.
    await flushBuildCache();
    const bakFixture = { 'bak2-key': makeEntry('bak2-key', { createdAt: Date.now(), html: '<p>bak2</p>' }) };
    await fs.writeFile(`${cacheFile}.bak`, JSON.stringify(bakFixture), 'utf-8');
    await fs.writeFile(cacheFile, 'x'.repeat(BUILD_CACHE_MAX_FILE_BYTES + 1), 'utf-8');
    const helper2 = path.join(TMP_DIR, 'p2-oversize-check.mts');
    await fs.writeFile(helper2, [
      `import { getBuildCacheEntry } from ${JSON.stringify(path.join(REPO_ROOT, 'server', 'agent', 'buildCache.ts'))};`,
      'const fresh = await getBuildCacheEntry("bak2-key", { account: false });',
      'console.log(JSON.stringify({ html: fresh?.html ?? null }));',
      '',
    ].join('\n'), 'utf-8');
    const out2 = execFileSync(process.execPath, [TSX_CLI, helper2], { cwd: TMP_DIR, encoding: 'utf-8', timeout: 60000 });
    const parsed2 = JSON.parse(out2.trim().split('\n').pop() ?? '{}') as { html?: string | null };
    assert.strictEqual(parsed2.html, '<p>bak2</p>', `oversize primary must fall back to .bak, got: ${out2}`);
  });

} finally {
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`build-cache: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`build-cache: all ${String(checks)} checks passed`);
