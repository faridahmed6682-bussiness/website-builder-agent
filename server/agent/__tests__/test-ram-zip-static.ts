// RAM Wave 2 S13 — ZIP exact-alloc + static cache headers (R11 F3/F6).
//
// Run: npx tsx server/agent/__tests__/test-ram-zip-static.ts
// Exit 0 on pass, non-zero on failure.
//
// Cases:
//   - streamZip allocates per-file (fstat size + 1), not a zero-filled
//     5 MB buffer per entry; empty / small / exact-cap files round-trip
//     through AdmZip, over-cap files are still skipped
//   - already-compressed extensions are stored raw (method 0), text is
//     deflated (method 8, level 1); both unzip byte-identical
//   - SkippedList stores at most 1,000 paths but counts the rest
//     exactly; a stopped walk renders the count as a lower bound
//   - static headers: hashed dist /assets/* immutable 1y,
//     index.html/sw.js/manifest no-cache, missing asset 404 (not SPA
//     HTML), /generated immutable only for UUID names
//   - /projects no-store is untouched (privacy decision pending)

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import AdmZip from 'adm-zip';
import express from 'express';
import {
  isStoredRawZipName,
  SkippedList,
  StreamingZipWriter,
  ZIP_ENTRY_MAX_BYTES,
  ZIP_MAX_SKIPPED_LISTED,
} from '../streamZip.ts';
import {
  distCacheControl,
  distStaticSetHeaders,
  generatedCacheControl,
  generatedStaticSetHeaders,
  IMMUTABLE_CACHE_CONTROL,
  isMissingStaticAssetPath,
  isUuidGeneratedName,
  NO_CACHE_CONTROL,
} from '../staticCacheHeaders.ts';

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok - ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.error(`  FAIL - ${name}: ${msg}`);
  }
}

function collectZip(): { out: PassThrough; done: Promise<Buffer> } {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => out.on('end', () => resolve(Buffer.concat(chunks))));
  return { out, done };
}

/** Compression method per entry name, from the central directory. */
function zipMethods(buf: Buffer): Map<string, number> {
  const methods = new Map<string, number>();
  for (let i = 0; i + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(i) !== 0x02014b50) continue;
    const nameLen = buf.readUInt16LE(i + 28);
    const name = buf.subarray(i + 46, i + 46 + nameLen).toString('utf-8');
    methods.set(name, buf.readUInt16LE(i + 10));
    i += 46 + nameLen - 1;
  }
  return methods;
}

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ram-s13-'));
try {
  // ---------------------------------------------------------------- ZIP
  await check('exact-size allocation + level-1 deflate in source (no 5 MB zero-fill per file)', async () => {
    const src = await fs.readFile(new URL('../streamZip.ts', import.meta.url), 'utf-8');
    assert.ok(src.includes('Math.min(fst.size + 1'), 'alloc must be sized from fstat');
    assert.ok(!src.includes('Buffer.alloc(ZIP_ENTRY_MAX_BYTES + 1)'), 'no fixed 5 MB alloc');
    assert.ok(src.includes('deflateRawSync(data, { level: 1 })'), 'deflate level 1');
    assert.ok(!src.includes('level: 6'), 'level 6 gone');
  });

  await check('stored-raw extension classification', () => {
    for (const n of ['a.png', 'a.JPG', 'dir/b.mp4', 'c.zip', 'd.tar.gz', 'e.woff2', 'f.pdf', 'g.docx']) {
      assert.ok(isStoredRawZipName(n), `${n} stored raw`);
    }
    for (const n of ['a.txt', 'b.ts', 'c.html', 'd.svg', 'e.json', 'noext', 'f.wasm']) {
      assert.ok(!isStoredRawZipName(n), `${n} deflated`);
    }
  });

  await check('zip round-trip: stored + deflated + empty + small files unzip byte-identical', async () => {
    const small = path.join(base, 'small.txt');
    await fs.writeFile(small, 'hello zip\n');
    const empty = path.join(base, 'empty.txt');
    await fs.writeFile(empty, '');
    const pngBytes = crypto.randomBytes(64 * 1024);
    const png = path.join(base, 'photo.png');
    await fs.writeFile(png, pngBytes);
    const bigText = Buffer.from('compressible line of text\n'.repeat(8000), 'utf-8');
    const { out, done } = collectZip();
    const zip = new StreamingZipWriter(out);
    assert.strictEqual(await zip.addFile('small.txt', small), 'added');
    assert.strictEqual(await zip.addFile('empty.txt', empty), 'added');
    assert.strictEqual(await zip.addFile('photo.png', png), 'added');
    await zip.addBuffer('big.txt', bigText);
    await zip.addBuffer('inner.zip', crypto.randomBytes(4096));
    await zip.finish();
    out.end();
    const buf = await done;
    const readBack = new AdmZip(buf);
    assert.strictEqual(readBack.getEntry('small.txt')?.getData().toString('utf-8'), 'hello zip\n');
    assert.strictEqual(readBack.getEntry('empty.txt')?.getData().length, 0);
    assert.ok(readBack.getEntry('photo.png')?.getData().equals(pngBytes), 'png bytes identical');
    assert.ok(readBack.getEntry('big.txt')?.getData().equals(bigText), 'big text identical');
    const methods = zipMethods(buf);
    assert.strictEqual(methods.get('photo.png'), 0, 'png stored raw');
    assert.strictEqual(methods.get('inner.zip'), 0, 'zip stored raw');
    assert.strictEqual(methods.get('big.txt'), 8, 'text deflated');
    assert.ok(buf.length < bigText.length, 'deflate actually shrank the archive');
  });

  await check('exact-cap file added, over-cap file skipped (bounded read still guards)', async () => {
    const exact = path.join(base, 'exact.txt');
    await fs.writeFile(exact, Buffer.alloc(ZIP_ENTRY_MAX_BYTES, 'a'));
    const over = path.join(base, 'over.txt');
    await fs.writeFile(over, Buffer.alloc(ZIP_ENTRY_MAX_BYTES + 1, 'a'));
    const { out, done } = collectZip();
    const zip = new StreamingZipWriter(out);
    assert.strictEqual(await zip.addFile('exact.txt', exact), 'added');
    assert.strictEqual(await zip.addFile('over.txt', over), 'skipped-too-large');
    await zip.finish();
    out.end();
    const readBack = new AdmZip(await done);
    assert.strictEqual(readBack.getEntry('exact.txt')?.getData().length, ZIP_ENTRY_MAX_BYTES);
    assert.strictEqual(readBack.getEntry('over.txt'), null);
  });

  await check('SkippedList caps stored paths, counts the rest exactly', () => {
    const skipped = new SkippedList();
    for (let i = 0; i < 2500; i++) skipped.push(`path/${String(i)}.bin`);
    assert.strictEqual(skipped.length, 2500);
    assert.strictEqual(skipped.paths.length, ZIP_MAX_SKIPPED_LISTED);
    assert.ok(skipped.isCapped);
    const text = StreamingZipWriter.skippedListText('Skipped:', skipped);
    assert.ok(text.includes('path/999.bin'), '1000th path listed');
    assert.ok(!text.includes('path/1000.bin'), '1001st path not stored/listed');
    assert.ok(text.includes('1500 more skipped files'), 'exact omitted count');
    assert.ok(!text.includes('at least'), 'exact count is not a lower bound');
  });

  await check('stopped walk renders skipped count as a lower bound; plain arrays still work', () => {
    const skipped = new SkippedList();
    for (let i = 0; i < 1200; i++) skipped.push(`p/${String(i)}`);
    skipped.markWalkStopped();
    const text = StreamingZipWriter.skippedListText('Skipped:', skipped);
    assert.ok(text.includes('at least 200 more skipped files'), 'lower-bound wording');
    assert.ok(text.includes('not counted'), 'walk-stop disclosed');
    const legacy = StreamingZipWriter.skippedListText('Skipped:', ['a.txt', 'b.txt']);
    assert.ok(legacy.includes('a.txt') && legacy.includes('b.txt') && !legacy.includes('more skipped'));
  });

  // ------------------------------------------------------- header policy
  await check('dist cache policy: assets immutable, index/sw/manifest no-cache', () => {
    const dist = '/srv/dist';
    assert.strictEqual(distCacheControl('/srv/dist/assets/index-AbC123.js', dist), IMMUTABLE_CACHE_CONTROL);
    assert.strictEqual(distCacheControl('/srv/dist/assets/nested/chunk-x.css', dist), IMMUTABLE_CACHE_CONTROL);
    assert.strictEqual(distCacheControl('/srv/dist/index.html', dist), NO_CACHE_CONTROL);
    assert.strictEqual(distCacheControl('/srv/dist/sw.js', dist), NO_CACHE_CONTROL);
    assert.strictEqual(distCacheControl('/srv/dist/manifest.webmanifest', dist), NO_CACHE_CONTROL);
    assert.strictEqual(distCacheControl('/srv/dist/manifest.json', dist), NO_CACHE_CONTROL);
    assert.strictEqual(distCacheControl('/srv/dist/assets/index.html', dist), NO_CACHE_CONTROL, 'no-cache wins over assets');
    assert.strictEqual(distCacheControl('/srv/dist/favicon.ico', dist), null, 'other public files keep default');
    assert.strictEqual(distCacheControl('/srv/other/assets/x.js', dist), null, 'outside dist not immutable');
  });

  await check('generated cache policy: immutable only for UUID names', () => {
    const uuid = crypto.randomUUID();
    assert.ok(isUuidGeneratedName(`image-${uuid}.png`));
    assert.ok(isUuidGeneratedName(`img_${uuid}.jpg`));
    assert.ok(isUuidGeneratedName(`${uuid}.webp`));
    assert.strictEqual(generatedCacheControl(`/srv/public/generated/image-${uuid}.png`), 'private, max-age=31536000, immutable');
    for (const n of ['hero.png', 'my-image.png', `image-${uuid}-v2.png`, 'image-not-a-uuid.png']) {
      assert.ok(!isUuidGeneratedName(n), `${n} not UUID-named`);
      assert.strictEqual(generatedCacheControl(`/srv/public/generated/${n}`), 'private, max-age=86400');
    }
  });

  await check('missing-asset path classification', () => {
    for (const p of ['/assets/index-x.js', '/assets', '/sw.js', '/manifest.webmanifest', '/favicon.ico']) {
      assert.ok(isMissingStaticAssetPath(p), `${p} is an asset path`);
    }
    for (const p of ['/', '/dashboard', '/some/spa/route']) {
      assert.ok(!isMissingStaticAssetPath(p), `${p} is an SPA route`);
    }
  });

  await check('server.ts wiring: headers mounted, /projects no-store untouched', async () => {
    const src = await fs.readFile(new URL('../../../server.ts', import.meta.url), 'utf-8');
    assert.ok(src.includes('setHeaders: generatedStaticSetHeaders'), '/generated headers wired');
    assert.ok(src.includes('setHeaders: distStaticSetHeaders(distPath)'), 'dist headers wired');
    assert.ok(src.includes('isMissingStaticAssetPath(req.path)'), 'missing asset 404 wired');
    assert.ok(src.includes("'Cache-Control': NO_CACHE_CONTROL"), 'SPA index no-cache wired');
    assert.ok(src.includes("res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')"), '/projects no-store unchanged');
    assert.ok(!src.includes('private, no-cache'), '/projects privacy decision not pre-empted');
    assert.ok(!src.includes('const skipped: string[] = []'), 'no unbounded skipped arrays left in server.ts');
    const mem = await fs.readFile(new URL('../memory.ts', import.meta.url), 'utf-8');
    assert.ok(!mem.includes('skipped: string[]'), 'no unbounded skipped arrays left in memory.ts');
    assert.ok(mem.includes('new SkippedList()'), 'backup uses bounded collector');
  });

  // ------------------------------------------------- express integration
  await check('express serving: headers, 304 revalidation, asset 404, SPA fallback', async () => {
    const dist = path.join(base, 'dist');
    const generated = path.join(base, 'generated');
    await fs.mkdir(path.join(dist, 'assets'), { recursive: true });
    await fs.mkdir(generated, { recursive: true });
    await fs.writeFile(path.join(dist, 'index.html'), '<html>SPA-INDEX</html>');
    await fs.writeFile(path.join(dist, 'assets', 'app-AbC123.js'), 'console.log(1)');
    await fs.writeFile(path.join(dist, 'sw.js'), '// sw');
    await fs.writeFile(path.join(dist, 'manifest.webmanifest'), '{}');
    const uuid = crypto.randomUUID();
    await fs.writeFile(path.join(generated, `image-${uuid}.png`), Buffer.from([0x89, 0x50]));
    await fs.writeFile(path.join(generated, 'hero.png'), Buffer.from([0x89, 0x50]));

    const app = express();
    app.use('/generated', express.static(generated, { setHeaders: generatedStaticSetHeaders }));
    app.use(express.static(dist, { setHeaders: distStaticSetHeaders(dist) }));
    app.get('*', (req, res) => {
      if (isMissingStaticAssetPath(req.path)) {
        res.status(404).send('Not found');
        return;
      }
      res.sendFile(path.join(dist, 'index.html'), { headers: { 'Cache-Control': NO_CACHE_CONTROL } });
    });
    const server = app.listen(0);
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const origin = `http://127.0.0.1:${String(addr.port)}`;

      const asset = await fetch(`${origin}/assets/app-AbC123.js`);
      assert.strictEqual(asset.status, 200);
      assert.strictEqual(asset.headers.get('cache-control'), IMMUTABLE_CACHE_CONTROL);
      const etag = asset.headers.get('etag');
      assert.ok(etag, 'etag emitted');
      await asset.text();
      // Raw http, not fetch: undici treats If-None-Match as a
      // forbidden header and silently drops it.
      const revalidated = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        http.get(`${origin}/assets/app-AbC123.js`, { headers: { 'If-None-Match': etag } }, (r) => {
          let body = '';
          r.on('data', (c: Buffer) => { body += c.toString(); });
          r.on('end', () => resolve({ status: r.statusCode ?? 0, body }));
        }).on('error', reject);
      });
      assert.strictEqual(revalidated.status, 304, 'unchanged asset revalidates to 304');
      assert.strictEqual(revalidated.body, '');

      for (const p of ['/', '/index.html', '/sw.js', '/manifest.webmanifest']) {
        const r = await fetch(`${origin}${p}`);
        assert.strictEqual(r.status, 200, p);
        assert.strictEqual(r.headers.get('cache-control'), NO_CACHE_CONTROL, `${p} no-cache`);
        await r.text();
      }

      const missing = await fetch(`${origin}/assets/gone-XyZ.js`);
      assert.strictEqual(missing.status, 404, 'missing hashed asset 404s');
      assert.ok(!(await missing.text()).includes('SPA-INDEX'), 'missing asset is not SPA HTML');

      const spa = await fetch(`${origin}/some/spa/route`);
      assert.strictEqual(spa.status, 200);
      assert.strictEqual(spa.headers.get('cache-control'), NO_CACHE_CONTROL);
      assert.ok((await spa.text()).includes('SPA-INDEX'));

      const genUuid = await fetch(`${origin}/generated/image-${uuid}.png`);
      assert.strictEqual(genUuid.headers.get('cache-control'), 'private, max-age=31536000, immutable');
      await genUuid.arrayBuffer();
      const genNamed = await fetch(`${origin}/generated/hero.png`);
      assert.strictEqual(genNamed.headers.get('cache-control'), 'private, max-age=86400');
      await genNamed.arrayBuffer();
    } finally {
      server.close();
    }
  });
} finally {
  await fs.rm(base, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`ram-zip-static: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`ram-zip-static: all ${String(checks)} checks passed`);
