import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// B15-M5: loud bundle-size budget. Any emitted JS chunk over the
// precache cap fails the build instead of being silently dropped
// from the service-worker precache by workbox.
const MAX_CHUNK_BYTES = 1.2 * 1024 * 1024; // C14-L2 tightened (was 2.6MB)
const MAX_ENTRY_BYTES = 900 * 1024;
function chunkSizeGuard() {
  return {
    name: 'chunk-size-guard',
    generateBundle(_options: unknown, bundle: Record<string, { type: string; code?: string; source?: string | Uint8Array; fileName: string }>) {
      for (const chunk of Object.values(bundle)) {
        // C15-L1: measure BYTES (workbox's cap is bytes), not UTF-16
        // code units — Bengali-heavy chunks diverged ~13%, so a
        // chunk could pass here and still be silently dropped from
        // the precache. CSS/other assets are checked too.
        const cap = /assets\/index-/.test(chunk.fileName) ? MAX_ENTRY_BYTES : MAX_CHUNK_BYTES;
        const body = chunk.type === 'chunk' ? chunk.code : chunk.source;
        if (body === undefined) continue;
        const bytes = typeof body === 'string' ? Buffer.byteLength(body, 'utf-8') : body.byteLength;
        if (bytes > cap) {
          throw new Error(
            `chunk ${chunk.fileName} is ${(bytes / 1024 / 1024).toFixed(2)} MB, over the ${(cap / 1024 / 1024).toFixed(1)} MB precache budget — split it (manualChunks/lazy) instead of raising the cap silently`,
          );
        }
      }
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [
      chunkSizeGuard(),
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'prompt',
        manifest: {
          id: '/',
          name: 'Nexus AI Studio',
          short_name: 'Nexus AI',
          description: 'Full-stack AI coding studio & website builder. Installable PWA; the app shell loads offline, live features need a connection.',
          lang: 'bn',
          // B15-L8: 'developer tools' is not a standard manifest category.
          categories: ['productivity', 'utilities'],
          theme_color: '#020617',
          background_color: '#020617',
          display: 'standalone',
          start_url: '/',
          scope: '/',
          shortcuts: [
            {
              name: 'New chat',
              short_name: 'New chat',
              description: 'Start a new builder chat',
              url: '/?new=1',
              icons: [{ src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' }],
            },
          ],
          // C15-L3: no screenshots yet (richer Android install UI)
          // — needs a real captured screenshot asset; re-check
          // 2027-01-14. Shortcut ?new=1 is handled in App.tsx.
          icons: [
            {
              src: '/pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        // B15-L1: globPatterns already matches the manifest icons;
        // vite-plugin-pwa appending them again duplicated every icon
        // in the precache manifest.
        includeManifestIcons: false,
        workbox: {
          // B14-M1/C15-M1: precache the shell's whole static
          // closure — index + entry chunk + the vendor/shared
          // chunks the entry imports (vendor-react/motion/firebase,
          // rolldown-runtime, createLucideIcon) + css/icons. The
          // old 'assets/index-*.js' glob precached a LAZY coder
          // chunk and missed every vendor import, so the offline
          // shell blanked after first visit. The entry is renamed
          // entry-* below so lazy index-* chunks stay runtime-only.
          // scripts/check-precache.mjs asserts this closure in CI.
          globPatterns: [
            'index.html',
            'assets/entry-*.js',
            'assets/index-*.css',
            'assets/vendor-*.js',
            'assets/rolldown-runtime-*.js',
            'assets/createLucideIcon-*.js',
            '*.{ico,png,svg}',
          ],
          runtimeCaching: [
            {
              urlPattern: /\/assets\/.*\.(?:js|css)$/,
              handler: 'CacheFirst',
              options: { cacheName: 'nexus-chunks', expiration: { maxEntries: 64, maxAgeSeconds: 30 * 24 * 60 * 60 } },
            },
          ],
          navigateFallbackDenylist: [/^\/api\//, /^\/api$/, /^\/v1\//, /^\/v1$/, /^\/projects\//, /^\/projects$/, /^\/generated\//, /^\/generated$/, /^\/internal\//, /^\/internal$/, /^\/photo-enhance\//, /^\/photo-enhance$/, /^\/ads\.txt$/],
          // B15-M5: was 5 MB — workbox SILENTLY excludes a chunk over
          // the cap from the precache (build warning only), degrading
          // offline/installability with no failure. Cap just above
          // the current largest chunk; the bundle-size guard below
          // turns growth past it into a loud build failure.
          maximumFileSizeToCacheInBytes: 1.2 * 1024 * 1024,
        },
        // A15-M4: no precaching SW in dev (stale shell across HMR
        // sessions); opt in with PWA_DEV=1 when testing the PWA.
        devOptions: {
          enabled: process.env.PWA_DEV === '1',
          type: 'module',
        },
      }),
    ],
    build: {
      // C14-L2: don't preload motion/firebase vendor chunks on first
      // paint for a plain chat — they load on first use.
      modulePreload: {
        resolveDependencies: (_filename: string, deps: string[]) =>
          deps.filter((d) => !/vendor-(motion|firebase)/.test(d)),
      },
      rollupOptions: {
        output: {
          // C15-M1: distinct entry name so the precache glob can
          // take the entry without also taking lazy index-* chunks.
          entryFileNames: 'assets/entry-[hash].js',
          // B15-M5: split stable vendor code out of the app chunk so
          // an app-only deploy does not re-download React/Firebase/
          // Motion in the precache update on metered connections.
          manualChunks(id: string) {
            if (!id.includes('node_modules')) return undefined;
            if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'vendor-react';
            if (id.includes('node_modules/firebase') || id.includes('node_modules/@firebase')) return 'vendor-firebase';
            if (/node_modules\/(motion|framer-motion)\//.test(id)) return 'vendor-motion';
            return undefined;
          },
        },
      },
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // A15-M7: loopback by default (Termux/LAN exposure + DNS-
      // rebinding host check). Opt into LAN with VITE_HOST=0.0.0.0;
      // allowedHosts stays true only for that explicit opt-in.
      host: process.env.VITE_HOST || '127.0.0.1',
      port: 3000,
      allowedHosts: (process.env.VITE_HOST === '0.0.0.0' ? true : undefined) as true | undefined,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
