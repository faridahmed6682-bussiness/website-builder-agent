import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(() => {
  return {
    plugins: [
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
          categories: ['productivity', 'developer tools'],
          theme_color: '#020617',
          background_color: '#020617',
          display: 'standalone',
          start_url: '/',
          scope: '/',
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
        workbox: {
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2}'],
          navigateFallbackDenylist: [/^\/api\//, /^\/api$/, /^\/v1\//, /^\/v1$/, /^\/projects\//, /^\/projects$/, /^\/generated\//, /^\/generated$/, /^\/internal\//, /^\/internal$/],
          maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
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
      rollupOptions: {
        output: {
          manualChunks: (id: string) => {
            if (!id.includes('node_modules')) return undefined;
            if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'react';
            if (id.includes('@codesandbox')) return 'sandpack';
            if (id.includes('react-syntax-highlighter') || id.includes('prismjs') || id.includes('refractor')) return 'syntax';
            if (id.includes('firebase') || id.includes('@firebase')) return 'firebase';
            if (id.includes('motion') || id.includes('lucide-react')) return 'motion';
            return 'vendor';
          },
        },
      },
    },
    resolve: {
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
