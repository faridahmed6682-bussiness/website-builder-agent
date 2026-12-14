// C15-M1 guard: the PWA precache must contain the entry chunk's
// whole static dependency closure. The vendor split (manualChunks)
// moved React/Motion/Firebase out of the entry chunk, but the old
// globPatterns precached only index-*.{js,css} — so the offline
// shell loaded its entry chunk and then failed on the vendor
// imports (blank app), while a lazy coder chunk was precached.
// Run after `npm run build:api`: node scripts/check-precache.mjs
// Asserts every modulepreload / script / stylesheet referenced by
// dist/index.html appears in dist/sw.js's precache manifest.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const indexHtml = fs.readFileSync(path.join(dist, 'index.html'), 'utf-8');
const sw = fs.readFileSync(path.join(dist, 'sw.js'), 'utf-8');

const refs = new Set();
for (const m of indexHtml.matchAll(/(?:href|src)="(\/[^"]+\.(?:js|css))"/g)) refs.add(m[1].slice(1));
if (refs.size === 0) {
  console.error('check-precache: no js/css refs found in dist/index.html — build shape changed?');
  process.exit(1);
}
// Workbox precache entries are {url:"assets/...",revision:...} (or
// url:'...' depending on minification); collect every quoted
// asset path in sw.js and require each shell ref to be among them.
const precached = new Set();
for (const m of sw.matchAll(/["']((?:assets\/)?[A-Za-z0-9._/-]+\.(?:js|css|html|png|ico|svg|webmanifest))["']/g)) {
  precached.add(m[1].replace(/^\//, ''));
}
const missing = [...refs].filter((r) => !precached.has(r));
if (missing.length > 0) {
  console.error(`check-precache: ${String(missing.length)} shell asset(s) referenced by index.html are NOT precached (offline shell would blank):`);
  for (const r of missing) console.error(`  - ${r}`);
  console.error(`precached: ${[...precached].sort().join(', ')}`);
  process.exit(1);
}
let bytes = 0;
for (const r of precached) {
  try { bytes += fs.statSync(path.join(dist, r)).size; } catch { /* manifest/icon alias */ }
}
console.log(`check-precache: all ${String(refs.size)} shell refs precached (${String(precached.size)} precache entries, ~${String(Math.round(bytes / 1024))} KiB)`);
