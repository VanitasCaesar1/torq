import { readdirSync } from 'node:fs'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers'
import { defineConfig } from 'vitest/config'

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations')
  const schema = Math.max(...readdirSync('./migrations').map((name) => Number.parseInt(name, 10)))
  // Each project gets its own copy: the pool consumes the object it is given, so a shared one leaves the second project
  // without the constants.
  const define = { __TORQ_VERSION__: JSON.stringify('test'), __TORQ_SCHEMA__: String(schema) }
  // The rollout tests run about 1,000 launches each; shared CI runners need more than the 5 s default.
  const test = { setupFiles: ['./test/apply-migrations.ts'], testTimeout: 30_000 }
  return {
    test: {
      projects: [
        {
          define: { ...define },
          plugins: [
            cloudflareTest({
              main: './src/index.ts',
              wrangler: { configPath: './wrangler.test.jsonc' },
              miniflare: { bindings: { TEST_MIGRATIONS: migrations, TORQ_ADMIN_TOKEN: 'test-token' } },
            }),
          ],
          test: {
            ...test,
            name: 'device',
            include: ['test/**/*.test.ts'],
            exclude: ['test/**/console*.test.ts', 'test-bun/**'],
          },
        },
        {
          define: { ...define },
          plugins: [
            cloudflareTest({
              main: './src/console.ts',
              wrangler: { configPath: './wrangler.console.test.jsonc' },
              miniflare: {
                bindings: {
                  TEST_MIGRATIONS: migrations,
                  TORQ_ADMIN_TOKEN: 'test-token',
                  TORQ_AUTH_SECRET: 'test-auth-secret',
                  // Not a real key. The email tests look for it in every answer, row and log line.
                  RESEND_API_KEY: 're_test_0123456789abcdefghijklmnopqrstuv',
                },
                // DEVICE answers the device Worker's /v1/health, which is all a check asks of it. DEVICE_OLD answers as a
                // v4.1 Worker does, with no `schema`, for the `server_outdated` test. Every other outbound fetch goes
                // to the sink Worker, which records it (PR 16 reads the payloads from it).
                workers: [
                  {
                    name: 'torq-device-test',
                    modules: true,
                    script: `export default { fetch: () => Response.json({ ok: true, version: "test", schema: ${schema}, protocol: 2, serverKey: null, serverKeySlot: null, previousServerKeyId: null, previousServerKeySlot: null }) }`,
                  },
                  { name: 'torq-device-old-test', modules: true, scriptPath: './test/old-health-worker.ts' },
                  { name: 'torq-sink-test', modules: true, scriptPath: './test/sink-worker.ts' },
                ],
                serviceBindings: { DEVICE_OLD: 'torq-device-old-test', SINK: 'torq-sink-test' },
                outboundService: 'torq-sink-test',
              },
            }),
          ],
          test: { ...test, name: 'console', include: ['test/**/console*.test.ts'], exclude: ['test-bun/**'] },
        },
      ],
    },
  }
})
