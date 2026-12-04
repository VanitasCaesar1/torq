import { readdirSync } from "node:fs";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  const schema = Math.max(...readdirSync("./migrations").map((name) => Number.parseInt(name, 10)));
  // Each project gets its own copy: the pool consumes the object it is given, so a shared one leaves the second project
  // without the constants.
  const define = { __TORQ_VERSION__: JSON.stringify("test"), __TORQ_SCHEMA__: String(schema) };
  // The rollout tests run about 1,000 launches each; shared CI runners need more than the 5 s default.
  const test = { setupFiles: ["./test/apply-migrations.ts"], testTimeout: 30_000 };
  return {
    test: {
      projects: [
        {
          define: { ...define },
          plugins: [
            cloudflareTest({
              main: "./src/index.ts",
              wrangler: { configPath: "./wrangler.test.jsonc" },
              miniflare: { bindings: { TEST_MIGRATIONS: migrations, TORQ_ADMIN_TOKEN: "test-token" } },
            }),
          ],
          test: { ...test, name: "device", include: ["test/**/*.test.ts"], exclude: ["test/console*.test.ts"] },
        },
        {
          define: { ...define },
          plugins: [
            cloudflareTest({
              main: "./src/console.ts",
              wrangler: { configPath: "./wrangler.console.test.jsonc" },
              miniflare: {
                bindings: {
                  TEST_MIGRATIONS: migrations,
                  TORQ_ADMIN_TOKEN: "test-token",
                  TORQ_AUTH_SECRET: "test-auth-secret",
                },
                // DEVICE is a stand-in for the device Worker until a check calls it.
                workers: [
                  {
                    name: "torq-device-test",
                    modules: true,
                    script: `export default { fetch: () => Response.json({ ok: true, version: "test", schema: ${schema} }) }`,
                  },
                ],
              },
            }),
          ],
          test: { ...test, name: "console", include: ["test/console*.test.ts"] },
        },
      ],
    },
  };
});
