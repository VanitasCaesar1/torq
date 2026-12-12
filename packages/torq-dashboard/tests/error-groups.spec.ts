/**
 * Error groups in the console (docs/designs/error-reports.md, "Error groups in the console"): the release page's Errors
 * section and the inbox's Top errors. The groups come from the mocks in tests/screens.ts; the map is the real composed
 * map of PR 4's fixture, so offset 3930 is `src/cart.ts:7:37` and 4037 has no position. None of these tests compares a
 * screenshot.
 */
import { expect, test, type Page } from '@playwright/test'
import { IDS, ORIGIN, SCREENS, layer, open, openErrorsClear } from './screens'

const screen = (name: string) => SCREENS.find((s) => s.name === name)!
const errors = (page: Page) => page.locator('#errors:visible')
const rows = (page: Page) => errors(page).locator('[data-slot="error-group"]')
const toast = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text })
const ERRORS_ROUTE = `**/v1/dash/releases/${IDS.NEW}/errors`

test('each group is a row with its top frame at its source position, most reports first', async ({ page }) => {
  await open(page, screen('errors'))
  await expect(errors(page).getByRole('heading', { name: 'Errors', exact: true })).toBeVisible()
  await expect(rows(page)).toHaveCount(3)
  await expect(rows(page).nth(0)).toContainText('src/cart.ts:7:37')
  await expect(rows(page).nth(0)).toContainText('214 reports · ended the update on 41 devices')
  // A group with no ended update leaves the middle part out; an offset the map doesn't know stays an offset.
  await expect(rows(page).nth(1)).toContainText('38 reports')
  await expect(rows(page).nth(1)).not.toContainText('ended the update')
  await expect(rows(page).nth(2)).toContainText('bytecode 4037')
  await expect(rows(page).nth(2)).toContainText('9 reports · ended the update on 2 devices')
  await expect(errors(page).locator('[data-slot="no-source-map"]')).toHaveCount(0)
  await expect(errors(page).locator('[data-slot="error-totals"]')).toHaveText(
    '1,920 errors in all. Groups count launches, at most one per launch and error.',
  )
})

test('without a map the rows show offsets, and one line says how to store a map', async ({ page }) => {
  await open(page, screen('errors-no-map'))
  await expect(rows(page).nth(0)).toContainText('bytecode 3930')
  const note = errors(page).locator('[data-slot="no-source-map"]')
  await expect(note).toContainText('has no source map, so frames show bytecode offsets.')
  await expect(note).toContainText('torq source-map upload')
})

test('a group that took an evicted one’s slot says "at most"', async ({ page }) => {
  await open(page, screen('errors-evicted'))
  await expect(rows(page).nth(1)).toContainText('at most 120 reports')
  await expect(rows(page).nth(0)).not.toContainText('at most')
  await expect(rows(page).nth(2)).not.toContainText('at most')
})

test('a row opens to its sample, symbolicated, and Copy copies it as text', async ({ page }) => {
  await page.addInitScript(() => {
    ;(window as unknown as { copied: string[] }).copied = []
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: (text: string) =>
          Promise.resolve(void (window as unknown as { copied: string[] }).copied.push(text)),
      },
    })
  })
  await open(page, screen('errors'))
  const button = rows(page).nth(0).getByRole('button').first()
  await expect(button).toHaveAttribute('aria-expanded', 'false')
  await button.click()
  await expect(button).toHaveAttribute('aria-expanded', 'true')
  const sample = errors(page).locator('[data-slot="error-sample"]')
  await expect(sample).toContainText('at src/cart.ts:7:37')
  await expect(sample).toContainText('at 4037')
  await expect(sample).not.toContainText('address at')
  await rows(page).nth(0).getByRole('button', { name: 'Copy', exact: true }).click()
  await expect(toast(page, 'Copied')).toBeVisible()
  const copied = await page.evaluate(() => (window as unknown as { copied: string[] }).copied)
  expect(copied).toHaveLength(1)
  expect(copied[0]!.split('\n')).toHaveLength(8)
  expect(copied[0]).toContain('at src/cart.ts:7:37')
  await button.click()
  await expect(sample).toHaveCount(0)
})

test('with no groups the section keeps its title and says what will appear, with one action', async ({ page }) => {
  await open(page, screen('errors-empty'))
  await expect(errors(page).getByRole('heading', { name: 'Errors', exact: true })).toBeVisible()
  const empty = errors(page).locator('[data-slot="empty"]')
  await expect(empty.getByRole('heading')).toHaveText(/^No errors from /)
  await expect(empty).toContainText('appear here, grouped by where they were thrown.')
  await expect(empty.getByRole('button')).toHaveText(['Symbolicate a stack…'])
  // The preview is decoration: hidden from assistive technology, and none of it can be reached.
  await expect(empty.locator('[aria-hidden="true"] li')).toHaveCount(2)
  await expect(errors(page).locator('[data-slot="error-totals"]')).toHaveCount(0)
  await empty.getByRole('button').click()
  await expect(layer(page).getByRole('heading', { name: 'Symbolicate a stack' })).toBeVisible()
})

test('the skeleton rows are as high as the rows they stand for, and nothing else shows before the groups', async ({
  page,
}) => {
  await open(page, screen('errors-loading'))
  const skeleton = errors(page).locator('[data-slot="errors-skeleton"] > li')
  await expect(skeleton).toHaveCount(3)
  const heights = await skeleton.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height))
  // 56 px, and the rule between two rows is the 57th.
  for (const h of heights) expect(h).toBeGreaterThanOrEqual(56)
  for (const h of heights) expect(h).toBeLessThanOrEqual(57)
  await expect(errors(page).locator('[data-slot="empty"]')).toHaveCount(0)

  await page.unroute(ERRORS_ROUTE)
  const real = await open(page, screen('errors')).then(() =>
    rows(page).evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height)),
  )
  // Three rows take the room three skeleton rows held.
  const sum = (list: number[]) => Math.round(list.slice(0, 3).reduce((a, b) => a + b, 0))
  expect(sum(real)).toBe(sum(heights))
  for (const h of real) expect(h).toBeGreaterThanOrEqual(56)
  for (const h of real) expect(h).toBeLessThanOrEqual(57)
})

test('a list that can’t be read says so and tries again', async ({ page }) => {
  await open(page, screen('errors-error'))
  await expect(errors(page)).toContainText('Couldn’t load the errors.')
  await page.unroute(ERRORS_ROUTE)
  await page.route(ERRORS_ROUTE, (route) => route.fulfill({ json: { groups: [], sourceMap: null } }))
  await errors(page).getByRole('button', { name: 'Try again' }).click()
  await expect(errors(page).locator('[data-slot="empty"]')).toBeVisible()
})

test.describe('Clear groups', () => {
  test('asks first, says what goes, waits for the server, then shows the empty section', async ({ page }) => {
    await open(page, screen('errors'))
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const sent: string[] = []
    await page.route(ERRORS_ROUTE, async (route) => {
      if (route.request().method() !== 'DELETE') return route.fallback()
      sent.push(route.request().method())
      await held
      return route.fulfill({ json: { cleared: 3 } })
    })
    await openErrorsClear(page)
    await expect(layer(page).getByRole('heading', { name: 'Clear error groups' })).toBeVisible()
    await expect(layer(page)).toContainText('Clears 3 groups of ')
    await expect(layer(page)).toContainText('Counts in Failure reasons stay.')
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
    expect(sent).toEqual([])

    await layer(page).locator('[data-slot="confirm"]').click()
    await expect(layer(page).locator('[data-slot="confirm"]')).toHaveAttribute('aria-busy', 'true')
    // The server has not answered: the rows are still there.
    await expect(rows(page)).toHaveCount(3)
    release()
    await expect(toast(page, 'Cleared 3 groups.')).toBeVisible()
    await expect(layer(page)).toHaveCount(0)
    await expect(rows(page)).toHaveCount(0)
    await expect(errors(page).locator('[data-slot="empty"]')).toBeVisible()
    expect(sent).toEqual(['DELETE'])
  })

  test('a failure says why, keeps the dialog and the rows, and can be tried again', async ({ page }) => {
    await open(page, screen('errors'))
    let calls = 0
    await page.route(ERRORS_ROUTE, (route) => {
      if (route.request().method() !== 'DELETE') return route.fallback()
      calls += 1
      return calls === 1
        ? route.fulfill({ status: 503, json: { error: 'unavailable', message: 'the database is busy' } })
        : route.fulfill({ json: { cleared: 3 } })
    })
    await openErrorsClear(page)
    await layer(page).locator('[data-slot="confirm"]').click()
    await expect(layer(page).getByRole('alert')).toContainText('Couldn’t clear the groups. The database is busy.')
    await expect(rows(page)).toHaveCount(3)
    await expect(layer(page).locator('[data-slot="confirm"]')).toContainText('Try again')
    await layer(page).locator('[data-slot="confirm"]').click()
    await expect(toast(page, 'Cleared 3 groups.')).toBeVisible()
    await expect(rows(page)).toHaveCount(0)
  })

  test('is off for a viewer, with its reason, and with no groups to clear', async ({ page }, info) => {
    await open(page, screen('errors-viewer'))
    await page.locator('[data-action="errors-more"]:visible').click()
    const item = page.locator('[data-action-item="errors-clear"]')
    await expect(item).toHaveAttribute('aria-disabled', 'true')
    if (!info.project.name.includes('phone')) {
      await item.hover()
      await expect(page.getByRole('tooltip').first()).toContainText('Owners can clear groups.')
    }
    await page.keyboard.press('Escape')

    await open(page, screen('errors-empty'))
    await page.locator('[data-action="errors-more"]:visible').click()
    await expect(page.locator('[data-action-item="errors-clear"]')).toHaveAttribute('aria-disabled', 'true')
  })
})

test('Symbolicate a stack… opens from the section, and the map is downloaded once for rows and dialog', async ({
  page,
}, info) => {
  const maps: string[] = []
  page.on('request', (request) => {
    if (request.url().endsWith('/source-map')) maps.push(request.url())
  })
  await open(page, screen('errors'))
  await expect(rows(page).nth(0)).toContainText('src/cart.ts:7:37')
  if (info.project.name.includes('phone')) {
    // The phone keeps the button in the `…` menu.
    await page.locator('[data-action="errors-more"]:visible').click()
    await page.locator('[data-action-item="errors-symbolicate"]').click()
  } else {
    await errors(page).getByRole('button', { name: 'Symbolicate a stack…' }).click()
  }
  await expect(layer(page).getByRole('heading', { name: 'Symbolicate a stack' })).toBeVisible()
  await expect(layer(page).getByLabel('Stack')).toBeVisible()
  expect(maps).toHaveLength(1)
})

test('the inbox item’s Top errors lists the first three groups, each a link to the release', async ({ page }) => {
  await open(page, screen('inbox-top-errors'))
  const block = page.locator('[data-slot="top-errors"]')
  await expect(block.getByRole('heading', { name: 'Top errors' })).toBeVisible()
  const links = block.getByRole('link')
  await expect(links).toHaveCount(3)
  await expect(links.nth(0)).toContainText('src/cart.ts:7:37')
  await expect(links.nth(0)).toHaveAttribute('href', `/r/${IDS.NEW}`)
  await links.nth(0).click()
  await expect(page).toHaveURL(`${ORIGIN}/r/${IDS.NEW}`)
})

test('an item whose release has no groups shows no Top errors', async ({ page }) => {
  await open(page, { ...screen('inbox-top-errors'), before: screen('errors-empty').before })
  await expect(page.locator('[data-slot="item-detail"]')).toBeVisible()
  await expect(page.locator('[data-slot="top-errors"]')).toHaveCount(0)
})
