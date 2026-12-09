/**
 * The Compare screen (docs/designs/dashboard.md, Screens → Compare). Most tests read the real server and the fixture: the
 * new release (508 first launches, 31 failures) against the one before it (5,510 launches, 22 failures). The last ones
 * mock the answer, for the states the fixture has no data for.
 */
import { expect, test, type Page } from '@playwright/test'
import type { CompareResponse } from 'torq-protocol'
import { IDS, NOW, ORIGIN, fixClock, settle, signIn } from './screens'

const table = (page: Page) => page.locator('[data-slot="compare-table"]')
const row = (page: Page, name: string | RegExp) => table(page).getByRole('row', { name })

async function go(page: Page, path: string, role: 'owner' | 'viewer' = 'owner'): Promise<void> {
  await fixClock(page.context())
  await signIn(page.context(), role)
  await page.goto(`${ORIGIN}${path}`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
}

const counts = (f: number, n: number) => ({ f, n, downloads: 0, jsErrors: 0, activeDeviceDays: 0, notMarked: 0 })

/** The real answer for the pair, changed by `change`. */
async function patchCompare(page: Page, change: (body: CompareResponse) => void): Promise<void> {
  await page.route('**/v1/dash/compare?*', async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'x-torq-now': NOW } })
    const body = (await response.json()) as CompareResponse
    change(body)
    await route.fulfill({ response, json: body })
  })
}

test.describe('the Compare screen', () => {
  test('opens from the Release page with the previous release, and shows both columns', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    await page.getByRole('link', { name: 'Compare…' }).click()
    await expect(page).toHaveURL(new RegExp(`/compare/${IDS.NEW}/${IDS.PREVIOUS}$`))
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Compare')
    await expect(row(page, /^Launches/)).toContainText('508')
    await expect(row(page, /^Launches/)).toContainText('5,510')
    await expect(row(page, /^Failures/)).toContainText('31')
    await expect(row(page, /^Failures/)).toContainText('22')
    await expect(row(page, /^Failure rate/)).toContainText('6.1%')
    await expect(row(page, /^Failure rate/)).toContainText('0.4%')
    await expect(row(page, /^Failure rate/)).toContainText('95% interval')
    await expect(row(page, /^Not marked healthy/)).toContainText('9')
    await expect(row(page, /^JavaScript errors per 1,000/)).not.toContainText('NaN')
  })

  test('says the verdict and the rollout note', async ({ page }) => {
    await go(page, `/compare/${IDS.NEW}/${IDS.PREVIOUS}`)
    await expect(page.locator('[data-slot="verdict"]')).toHaveText(
      /^v4 fails more often than v3: 5\.\d points higher\.$/,
    )
    await expect(page.getByText('A rollout compares people updating with people installing.')).toBeVisible()
    await expect(page.getByText(/Counted over \d+ \w+ to 5 Dec \(UTC\)/)).toBeVisible()
  })

  test('the verdict reverses with the sides', async ({ page }) => {
    await go(page, `/compare/${IDS.PREVIOUS}/${IDS.NEW}`)
    await expect(page.locator('[data-slot="verdict"]')).toHaveText(/fails less often than .*: 5\.\d points lower\./)
  })

  test('the range toggle asks the server for that many days and keeps the choice in the URL', async ({ page }) => {
    await go(page, `/compare/${IDS.NEW}/${IDS.PREVIOUS}`)
    const asked = page.waitForRequest(
      (request) => request.url().includes('/v1/dash/compare') && request.url().includes('days=7'),
    )
    await page.getByRole('radio', { name: '7 days' }).click()
    await asked
    await expect(page).toHaveURL(/days=7/)
    await expect(page.getByRole('radio', { name: '7 days' })).toBeChecked()
  })

  test('a picker changes one side and keeps the other', async ({ page }) => {
    await go(page, `/compare/${IDS.NEW}/${IDS.PREVIOUS}`)
    await page.getByLabel('Release on the right').selectOption(IDS.OLDER)
    await expect(page).toHaveURL(new RegExp(`/compare/${IDS.NEW}/${IDS.OLDER}`))
    await expect(row(page, /^Launches/)).toContainText('508')
    // The other side's release can't be chosen on this side.
    await expect(page.getByLabel('Release on the left').locator(`option[value="${IDS.OLDER}"]`)).toBeDisabled()
  })

  test('draws two activity charts', async ({ page }) => {
    await go(page, `/compare/${IDS.NEW}/${IDS.PREVIOUS}`)
    await expect(page.getByRole('heading', { name: 'Failure rate', level: 3 })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Healthy first launches', level: 3 })).toBeVisible()
  })

  test('a viewer can read it', async ({ page }) => {
    await go(page, `/compare/${IDS.NEW}/${IDS.PREVIOUS}`, 'viewer')
    await expect(row(page, /^Launches/)).toContainText('508')
  })

  test('the Release page offers no Compare… when there is no previous release', async ({ page }) => {
    await go(page, `/r/${IDS.ANDROID}`)
    await expect(page.getByRole('link', { name: 'Compare…' })).toHaveCount(0)
  })

  test('releases of different channels are refused with a way back', async ({ page }) => {
    await go(page, `/compare/${IDS.NEW}/${IDS.ANDROID}`)
    await expect(page.getByRole('heading', { name: 'Can’t compare these releases' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Go to the channel' })).toBeVisible()
  })

  test('an unknown release is a 404', async ({ page }) => {
    await go(page, `/compare/${IDS.NEW}/nope`)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nothing at this address')
  })

  test('says too few launches, and shows a dash for JavaScript errors with no active devices', async ({ page }) => {
    await patchCompare(page, (body) => {
      body.a.counts = counts(1, 12)
      body.b.counts = counts(5, 500)
    })
    await go(page, `/compare/${IDS.NEW}/${IDS.PREVIOUS}`)
    await expect(page.locator('[data-slot="verdict"]')).toHaveText('Too few launches on v4 to compare (12 of 20).')
    await expect(row(page, /^Failure rate/)).toContainText('1 of 12')
    await expect(row(page, /^JavaScript errors per 1,000/)).toContainText('—')
  })

  test('a failed load says so and offers Try again', async ({ page }) => {
    await page.route('**/v1/dash/compare?*', (route) =>
      route.fulfill({ status: 500, json: { error: 'internal', message: 'The database is busy.' } }),
    )
    await go(page, `/compare/${IDS.NEW}/${IDS.PREVIOUS}`)
    await expect(page.getByText('Couldn’t load this comparison.')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible()
  })
})
