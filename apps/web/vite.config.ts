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
        icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
      },
      workbox: {
        // The app shell is precached; API responses get runtime caching in Phase 1c.
        navigateFallbackDenylist: [/^\/api\//],
      },
    }),
  ],
  server: {
    // `wrangler dev` serves the API on :8787.
    proxy: { '/api': 'http://localhost:8787' },
  },
});
