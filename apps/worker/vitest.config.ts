import { fileURLToPath } from 'node:url';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations(
    fileURLToPath(new URL('./migrations', import.meta.url)),
  );
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.toml' },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BOOTSTRAP_TOKEN: 'test-bootstrap-token-0123456789abcdef',
            TELEGRAM_BOT_TOKEN: '123456:test-bot-token',
            TELEGRAM_WEBHOOK_SECRET: 'test-webhook-secret-0123456789abcdef',
            TRAKT_CLIENT_ID: 'test-trakt-client-id',
            TOKEN_ENCRYPTION_KEY: 'test-token-encryption-key-0123456789abcdef',
          },
        },
      }),
    ],
    test: {
      setupFiles: ['./test/applyMigrations.ts', './test/warmApi.ts'],
      // A local HTTP server for the tests that need workerd's own fetch.
      globalSetup: ['./test/slowServer.ts'],
    },
  };
});
