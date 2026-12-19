import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrationsPath = path.join(import.meta.dirname, "migrations");
      const migrations = await readD1Migrations(migrationsPath);
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BOT_TOKEN: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345",
            SECRET_KEY: "test-session-secret-key",
            WEBHOOK_SECRET: "test-webhook-secret",
            ADMIN_TELEGRAM_IDS: "900001",
            WEBAPP_URL: "https://nozanin-shop.workers.dev",
          },
        },
      };
    }),
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
