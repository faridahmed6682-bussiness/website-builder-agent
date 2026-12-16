// Photo Enhance PWA static integration checks.
// Run: npx tsx server/agent/__tests__/test-photo-enhance-pwa.ts
import assert from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const dir = path.join(root, 'public/photo-enhance');
let checks = 0;
function check(name: string, fn: () => void): void {
  checks += 1;
  try { fn(); console.log(`ok ${checks} - ${name}`); }
  catch (e) { console.error(`FAIL ${checks} - ${name}: ${e instanceof Error ? e.message : e}`); process.exitCode = 1; }
}

for (const f of ['index.html', 'app.js', 'style.css', 'sw.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png']) {
  check(`exists ${f}`, () => assert.ok(existsSync(path.join(dir, f)), f));
}
const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.webmanifest'), 'utf8'));
check('manifest installable fields', () => {
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.id, '/photo-enhance/');
  assert.equal(manifest.scope, '/photo-enhance/');
  assert.equal(manifest.start_url, '/photo-enhance/');
  assert.ok(manifest.icons.some((i: { sizes: string }) => i.sizes === '192x192'));
  assert.ok(manifest.icons.some((i: { sizes: string }) => i.sizes === '512x512'));
});
check('no external URLs in app.js (offline, no key leak)', () => {
  const js = readFileSync(path.join(dir, 'app.js'), 'utf8');
  assert.ok(!/https?:\/\//.test(js));
});
check('root SW denylist excludes /photo-enhance', () => {
  const vite = readFileSync(path.join(root, 'vite.config.ts'), 'utf8');
  assert.ok(vite.includes('/^\\/photo-enhance\\//'));
  assert.ok(vite.includes('/^\\/photo-enhance$/'));
});
check('index links manifest + registers sw relatively', () => {
  const html = readFileSync(path.join(dir, 'index.html'), 'utf8');
  assert.ok(html.includes('manifest.webmanifest'));
  const js = readFileSync(path.join(dir, 'app.js'), 'utf8');
  assert.ok(js.includes('serviceWorker'));
});
console.log(`${checks} checks, exit ${process.exitCode ?? 0}`);
