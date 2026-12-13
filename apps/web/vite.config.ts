import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        name: 'Episodios',
        short_name: 'Episodios',
        lang: 'es-AR',
        display: 'standalone',
        start_url: '/',
        background_color: '#0E0F12',
        theme_color: '#0E0F12',
        icons: [
          { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          {
            src: '/icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        navigateFallbackDenylist: [/^\/api\//],
        // Offline read-only (spec FR-26): the last answers of the screens'
        // GETs. Network first, so a fresh answer always wins online (a
        // stale-first cache would undo optimistic marks on refetch). The
        // cache holds one User's data: sign-out and the sign-in screen
        // delete it (src/api/offlineCache.ts).
        runtimeCaching: [
          {
            urlPattern: ({ url, request }) =>
              request.method === 'GET' &&
              url.origin === self.location.origin &&
              /^\/api\/(me|backlog|upcoming|shows)(\/|$)/.test(url.pathname),
            handler: 'NetworkFirst',
            options: {
              cacheName: 'api-read',
              networkTimeoutSeconds: 5,
              cacheableResponse: { statuses: [200] },
              expiration: { maxEntries: 200, maxAgeSeconds: 14 * 24 * 3600 },
            },
          },
        ],
      },
    }),
  ],
  server: {
    // `wrangler dev` serves the API on :8787.
    proxy: { '/api': 'http://localhost:8787' },
  },
});
