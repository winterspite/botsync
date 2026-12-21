import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
      return {
        main: "./src/index.ts",
        miniflare: {
          compatibilityDate: "2026-12-21",
          d1Databases: ["DB"],
          // Synthetic test-only values; never real secrets.
          bindings: {
            TEST_MIGRATIONS: migrations,
            PEER_A_TOKEN: "test-peer-a-token-" + "a".repeat(32),
            PEER_B_TOKEN: "test-peer-b-token-" + "b".repeat(32),
            PEER_A_TOKEN_NEXT: "test-peer-a-next-token-" + "c".repeat(32),
            PEER_A_WEBHOOK_URL: "https://hooks.example.test/peer-a",
            PEER_A_WEBHOOK_SECRET: "webhook-signing-secret-a-000000",
            PEER_B_WEBHOOK_URL: "https://hooks.example.test/peer-b",
            PEER_B_WEBHOOK_SECRET: "webhook-signing-secret-b-000000",
            ACCESS_TEAM_DOMAIN: "testteam.cloudflareaccess.com",
            ACCESS_AUD: "test-aud-" + "0".repeat(16),
            ALLOWED_EMAILS: "allowed@example.com, partner@example.com",
            RATE_LIMIT_PER_MINUTE: "60",
          },
        },
      };
    }),
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
