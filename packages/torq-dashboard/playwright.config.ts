import { defineConfig, devices } from '@playwright/test'
import { SCREENS_WORK } from './tests/work'

/**
 * Two kinds of test, both in WebKit at the two widths that matter, in both themes. Baselines are made in the pinned
 * Playwright container (`bun run test:e2e:update`), so fonts and anti-aliasing match CI. Axe runs on the same pages.
 *
 *  - The kit (`/_kit`) is read from Vite's dev server.
 *  - The screens and their behaviour are read from the built console on a local Torq server with the fixture in its
 *    database (tests/screens-server.ts). Chromium runs the passkey tests last: WebKit has no virtual authenticator.
 *
 *  - The live page of a sim host (`sim.spec.ts`) is its own build, served by tests/sim-gate.ts. WebKit at both widths,
 *    and Chromium, whose video decoder is the one most people have.
 *
 * `passkeys` is the last project and has no `dependencies`: Playwright's `--shard` keeps a project and its dependencies
 * in one shard, which put every screens test in one shard. CI shards the run (the `console-e2e` job in ci.yml), and each
 * machine has its own server and database, so no test may need what another file left behind.
 */
const KIT_PORT = Number(process.env.TORQ_KIT_PORT ?? 5273)
const SCREENS_PORT = Number(process.env.TORQ_SCREENS_PORT ?? 5373)
const SIM_PORT = Number(process.env.TORQ_SIM_PORT ?? 5473)
const sim = { testMatch: 'sim.spec.ts' }
const simUrl = `http://localhost:${SIM_PORT}`
const phone = { ...devices['iPhone 14'], viewport: { width: 375, height: 812 }, defaultBrowserType: 'webkit' as const }
const desktop = { ...devices['Desktop Safari'], viewport: { width: 1280, height: 800 } }

export default defineConfig({
  testDir: 'tests',
  snapshotPathTemplate: '{testDir}/__screenshots__/{projectName}/{arg}{ext}',
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01, animations: 'disabled' } },
  use: {
    locale: 'en-GB',
    timezoneId: 'UTC',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'phone', testMatch: 'kit.spec.ts', use: { ...phone, baseURL: `http://localhost:${KIT_PORT}` } },
    { name: 'desktop', testMatch: 'kit.spec.ts', use: { ...desktop, baseURL: `http://localhost:${KIT_PORT}` } },
    {
      name: 'screens-phone',
      testMatch: [
        'screens.spec.ts',
        'behaviour.spec.ts',
        'actions.spec.ts',
        'tokens.spec.ts',
        'inbox.spec.ts',
        'team.spec.ts',
        'feedback-settings.spec.ts',
        'feedback.spec.ts',
        'alerts.spec.ts',
        'announcements.spec.ts',
        'checks-banner.spec.ts',
        'compare.spec.ts',
        'experiments.spec.ts',
        'ramps.spec.ts',
        'symbolicate.spec.ts',
        'error-groups.spec.ts',
        'notify.spec.ts',
      ],
      use: phone,
    },
    {
      name: 'screens-desktop',
      testMatch: [
        'screens.spec.ts',
        'behaviour.spec.ts',
        'actions.spec.ts',
        'tokens.spec.ts',
        'inbox.spec.ts',
        'team.spec.ts',
        'feedback-settings.spec.ts',
        'feedback.spec.ts',
        'alerts.spec.ts',
        'announcements.spec.ts',
        'checks-banner.spec.ts',
        'compare.spec.ts',
        'experiments.spec.ts',
        'ramps.spec.ts',
        'symbolicate.spec.ts',
        'error-groups.spec.ts',
        'notify.spec.ts',
      ],
      use: desktop,
    },
    { ...sim, name: 'sim-phone', use: { ...phone, baseURL: simUrl } },
    { ...sim, name: 'sim-desktop', use: { ...desktop, baseURL: simUrl } },
    {
      ...sim,
      name: 'sim-chromium',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 }, baseURL: simUrl },
    },
    {
      name: 'passkeys',
      testMatch: 'passkeys.spec.ts',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } },
    },
  ],
  webServer: [
    {
      command: 'bun tests/sim-gate.ts',
      url: `${simUrl}/v1/health`,
      reuseExistingServer: !process.env.CI,
      env: { TORQ_SIM_PORT: String(SIM_PORT) },
      timeout: 120_000,
    },
    {
      command: `bunx vite --port ${KIT_PORT} --strictPort`,
      url: `http://localhost:${KIT_PORT}/_kit`,
      reuseExistingServer: !process.env.CI,
      env: { TORQ_RETOUCHE: 'off' },
      timeout: 60_000,
    },
    {
      command: 'bun tests/screens-server.ts',
      url: `http://localhost:${SCREENS_PORT}/v1/health`,
      reuseExistingServer: !process.env.CI,
      env: { TORQ_E2E_WORK: SCREENS_WORK, TORQ_SCREENS_PORT: String(SCREENS_PORT) },
      timeout: 300_000,
    },
  ],
})
