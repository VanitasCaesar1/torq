/**
 * The checks banner (docs/designs/dashboard.md, Navigation and the top bar → Checks banner): it shows under the top bar
 * when `checks.lastOk` is null or over 60 minutes old, links to Settings → Deployment, and gives way to the offline
 * banner. The fixture's last run finished 15 minutes before the fixed clock, so the other screens never show it.
 */
import { expect, test, type Page } from '@playwright/test'
import { NOW, ORIGIN, fixClock, minutesBeforeNow, patchLastOk, settle, signIn } from './screens'

const banner = (page: Page) => page.locator('[data-slot="checks-banner"]')

async function go(page: Page, lastOk: string | null | undefined, role: 'owner' | 'viewer' = 'owner') {
  await fixClock(page.context())
  await signIn(page.context(), role)
  if (lastOk !== undefined) await patchLastOk(page, lastOk)
  await page.goto(`${ORIGIN}/`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
}

test.describe('the checks banner', () => {
  test('is absent when the last run is recent, as the fixture has it', async ({ page }) => {
    await go(page, undefined)
    await expect(banner(page)).toHaveCount(0)
  })

  test('is absent at exactly 60 minutes and there from 61', async ({ page }) => {
    await go(page, minutesBeforeNow(60))
    await expect(banner(page)).toHaveCount(0)
    await page.unrouteAll()
    await patchLastOk(page, minutesBeforeNow(61))
    await page.reload()
    await expect(banner(page)).toHaveText(/Checks haven’t run since 10:59/)
  })

  test('says "yet" when no run has finished', async ({ page }) => {
    await go(page, null)
    await expect(banner(page)).toHaveText(/Checks haven’t run yet/)
    await expect(banner(page)).toHaveCSS('border-bottom-style', 'solid')
  })

  test('names the time of the last good run when it is over an hour old', async ({ page }) => {
    await go(page, minutesBeforeNow(78))
    await expect(banner(page)).toHaveText(/Checks haven’t run since 10:42/)
  })

  test('names the day when the last run was on an earlier one', async ({ page }) => {
    await go(page, new Date(Date.parse(NOW) - 26 * 3_600_000).toISOString())
    await expect(banner(page)).toHaveText(/Checks haven’t run since 4 Dec, 10:00/)
  })

  test('sits directly under the top bar, above the page', async ({ page }) => {
    await go(page, null)
    const bar = await page.locator('[data-slot="top-bar"]').boundingBox()
    const box = await banner(page).boundingBox()
    const frame = await page.locator('.frame').boundingBox()
    expect(Math.abs(box!.y - (bar!.y + bar!.height))).toBeLessThanOrEqual(1)
    expect(frame!.y).toBeGreaterThanOrEqual(box!.y + box!.height - 1)
  })

  test('links to Settings → Deployment, and the link opens it', async ({ page }) => {
    await go(page, null)
    const link = banner(page).getByRole('link', { name: 'Deployment' })
    await expect(link).toHaveAttribute('href', '/settings/deployment')
    await link.click()
    await expect(page).toHaveURL(/\/settings\/deployment$/)
    await expect(page.getByText('Console version')).toBeVisible()
  })

  test('every member sees it, a viewer too', async ({ page }) => {
    await go(page, null, 'viewer')
    await expect(banner(page)).toHaveText(/Checks haven’t run yet/)
    await banner(page).getByRole('link', { name: 'Deployment' }).click()
    await expect(page).toHaveURL(/\/settings\/deployment$/)
    await expect(page.getByText('Console version')).toBeVisible()
  })

  test('waits for the session, so a fresh deployment does not flash it while loading', async ({ page }) => {
    await fixClock(page.context())
    await signIn(page.context(), 'owner')
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    await page.route('**/v1/dash/me', async (route) => {
      await held
      const response = await route.fetch({ headers: { ...route.request().headers(), 'x-torq-now': NOW } })
      const body = await response.json()
      body.checks.lastOk = null
      await route.fulfill({ response, json: body })
    })
    await page.goto(`${ORIGIN}/`)
    await page.waitForTimeout(600)
    await expect(banner(page)).toHaveCount(0)
    release()
    await expect(banner(page)).toHaveText(/Checks haven’t run yet/)
  })

  test('gives way to the offline banner, and comes back with the connection', async ({ page, context }) => {
    await go(page, null)
    await expect(banner(page)).toHaveCount(1)
    await context.setOffline(true)
    await expect(page.getByRole('status').filter({ hasText: 'You’re offline' })).toBeVisible()
    await expect(banner(page)).toHaveCount(0)
    await context.setOffline(false)
    await expect(banner(page)).toHaveText(/Checks haven’t run yet/)
    await expect(page.locator('[data-slot="offline-banner"]')).toHaveCount(0)
  })
})
