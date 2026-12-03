import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    define: { __TORQ_VERSION__: JSON.stringify("test") },
    plugins: [
      cloudflareTest({
        main: "./src/index.ts",
        wrangler: { configPath: "./wrangler.test.jsonc" },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations, TORQ_ADMIN_TOKEN: "test-token" },
        },
      }),
    ],
    // The rollout tests run about 1,000 launches each; shared CI runners need more than the 5 s default.
    test: { setupFiles: ["./test/apply-migrations.ts"], testTimeout: 30_000 },
  };
});
