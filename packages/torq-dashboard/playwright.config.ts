import { defineConfig, devices } from '@playwright/test'

/**
 * Screenshots of the kit in WebKit at the two widths that matter, in both themes. Baselines are made in the pinned
 * Playwright container (`bun run test:e2e:update`), so fonts and anti-aliasing match CI. Axe runs on the same page.
 */
const PORT = 5273

export default defineConfig({
  testDir: 'tests',
  snapshotPathTemplate: '{testDir}/__screenshots__/{projectName}/{arg}{ext}',
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01, animations: 'disabled' } },
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: 'en-GB',
    timezoneId: 'UTC',
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'phone',
      use: { ...devices['iPhone 14'], viewport: { width: 375, height: 812 }, defaultBrowserType: 'webkit' },
    },
    { name: 'desktop', use: { ...devices['Desktop Safari'], viewport: { width: 1280, height: 800 } } },
  ],
  webServer: {
    command: `bunx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/_kit`,
    reuseExistingServer: !process.env.CI,
    env: { TORQ_RETOUCHE: 'off' },
    timeout: 60_000,
  },
})
