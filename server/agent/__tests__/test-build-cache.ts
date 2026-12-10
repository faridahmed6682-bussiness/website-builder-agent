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
  projectFingerprintForPreview,
  isCacheHitSafeForProject,
  getBuildCacheEntry,
  setBuildCacheEntry,
  buildCacheStats,
  buildCacheTotalBytes,
  flushBuildCache,
  BUILD_CACHE_MAX_ENTRIES,
  BUILD_CACHE_MAX_AGE_MS,
  BUILD_CACHE_MAX_HTML_BYTES,
  BUILD_CACHE_MAX_REPLY_BYTES,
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

  await check('R2-P1-S14-L7: key version is v2 — a pre-roster-change v1 key never hits', () => {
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
    // Same session, repeat prompt: already holds exactly this build.
    assert.strictEqual(isCacheHitSafeForProject(entry, projectFingerprintForPreview(shopAfter), shopAfter), true, 'identical preview must serve');
    // Project restored to the state the entry was built onto.
    assert.strictEqual(isCacheHitSafeForProject(entry, projectFingerprintForPreview(shopBefore), shopBefore), true, 'same-origin project must serve');
    // A DIFFERENT project asking the same prompt: must not serve.
    assert.strictEqual(isCacheHitSafeForProject(entry, projectFingerprintForPreview(otherHtml), otherHtml), false,
      'a foreign project must never be served another project\'s build');
    // Entry stored before projectFingerprint existed: only fresh/identical serve.
    const legacy = makeEntry('legacy-key', { html: shopAfter });
    assert.strictEqual(isCacheHitSafeForProject(legacy, '', null), true, 'legacy entry must serve a fresh session');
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

  await check('expired entry is dropped on load, fresh entry survives (fresh process)', async () => {
    // Let any pending debounced save from the checks above flush first,
    // or it would overwrite the fixture file below.
    await sleep(6000);
    const now = Date.now();
    const fixture = {
      'expired-key': makeEntry('expired-key', { createdAt: now - BUILD_CACHE_MAX_AGE_MS - 1000 }),
      'fresh-key': makeEntry('fresh-key', { createdAt: now, html: '<p>fresh</p>' }),
    };
    const cacheFile = path.join(TMP_DIR, 'data', 'build-cache.json');
    await fs.writeFile(cacheFile, JSON.stringify(fixture), 'utf-8');
    const helper = path.join(TMP_DIR, 'load-check.mts');
    await fs.writeFile(helper, [
      `import { getBuildCacheEntry } from ${JSON.stringify(path.join(REPO_ROOT, 'server', 'agent', 'buildCache.ts'))};`,
      'const expired = await getBuildCacheEntry("expired-key");',
      'const fresh = await getBuildCacheEntry("fresh-key");',
      'console.log(JSON.stringify({ expiredNull: expired === null, freshHtml: fresh?.html ?? null }));',
      '',
    ].join('\n'), 'utf-8');
    const out = execFileSync(process.execPath, [TSX_CLI, helper], { cwd: TMP_DIR, encoding: 'utf-8', timeout: 60000 });
    const parsed = JSON.parse(out.trim().split('\n').pop() ?? '{}') as { expiredNull?: boolean; freshHtml?: string | null };
    assert.strictEqual(parsed.expiredNull, true, `expired entry must be dropped on load, got: ${out}`);
    assert.strictEqual(parsed.freshHtml, '<p>fresh</p>', `fresh entry must survive load, got: ${out}`);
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
      'await setBuildCacheEntry({ key: "l4-trigger", prompt: "l4 trigger", model: "m1", task: "coding", reply: "ok", html: "<p>t</p>", createdAt: Date.now(), lastServedAt: Date.now(), hits: 0 });',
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
