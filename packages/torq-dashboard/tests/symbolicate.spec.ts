/**
 * Symbolicate a stack (docs/designs/error-reports.md, "Symbolication in the console"): the `…` menu's item, the dialog
 * that unpacks the release's map in the browser, and the Details row. The map is the real composed map of PR 4's
 * fixture, served gzipped; nothing but the map download leaves the page.
 */
import { expect, test, type Page } from '@playwright/test'
import { IDS, MAP_GZIP, ORIGIN, STACK, SCREENS, layer, open, openFromMenu } from './screens'

const screen = (name: string) => SCREENS.find((s) => s.name === name)!
const MAP_ROUTE = `**/v1/dash/releases/${IDS.NEW}/source-map`
const toast = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text })

/** The requests the page makes after it has loaded: the method and path of each. */
function watch(page: Page): string[] {
  const seen: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.origin === ORIGIN) seen.push(`${request.method()} ${url.pathname}`)
  })
  return seen
}

test('the Details row shows the map’s size', async ({ page }) => {
  await open(page, screen('release-source-map'))
  await expect(page.locator('dl > div').filter({ hasText: 'Source map' })).toContainText('48 KB')
})

test('the Details row says None for a release with no map', async ({ page }) => {
  await open(page, screen('release'))
  await expect(page.locator('dl > div').filter({ hasText: 'Source map' })).toContainText('None')
})

test('a pasted stack comes back with its frames at their source positions, and Copy copies it', async ({ page }) => {
  await page.addInitScript(() => {
    ;(window as unknown as { copied: string[] }).copied = []
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: (text: string) =>
          Promise.resolve(void (window as unknown as { copied: string[] }).copied.push(text)),
      },
    })
  })
  await open(page, screen('release-source-map'))
  const seen = watch(page)
  await openFromMenu('symbolicate')(page)
  const dialog = layer(page)
  await expect(dialog.getByRole('heading', { name: 'Symbolicate a stack' })).toBeVisible()
  // Nothing to copy until there is a result.
  await expect(dialog.getByRole('button', { name: 'Copy', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await dialog.getByLabel('Stack').fill(STACK)
  const result = dialog.getByLabel('Symbolicated stack')
  // Offset 3930 is the throw site: src/cart.ts line 7, column 37 (trace-mapping's column is 0-based, this is 1-based).
  await expect(result).toContainText('at src/cart.ts:7:37')
  await expect(result).toContainText('Uncaught Error: empty cart')
  await expect(result).toContainText('at 4037 (no source position)')
  await expect(result).not.toContainText('address at')
  await expect(dialog).toContainText('of 10 frames have a source position.')
  await dialog.getByRole('button', { name: 'Copy', exact: true }).click()
  await expect(toast(page, 'Copied')).toBeVisible()
  const copied = await page.evaluate(() => (window as unknown as { copied: string[] }).copied)
  expect(copied).toHaveLength(1)
  expect(copied[0]).toContain('    at src/cart.ts:7:37')
  // The map was downloaded once, and the stack went nowhere.
  expect(seen.filter((r) => r.endsWith('/source-map'))).toEqual([`GET /v1/dash/releases/${IDS.NEW}/source-map`])
  expect(seen.filter((r) => !r.startsWith('GET '))).toEqual([])
})

test('text with no bytecode frames says so, and the map is not downloaded again for a second paste', async ({
  page,
}) => {
  await open(page, screen('release-source-map'))
  const seen = watch(page)
  await openFromMenu('symbolicate')(page)
  const dialog = layer(page)
  await dialog.getByLabel('Stack').fill('Error: nope\n    at f (App.tsx:3:9)')
  await expect(dialog).toContainText('No bytecode frames in this text.')
  await expect(dialog.getByRole('button', { name: 'Copy', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await dialog.getByLabel('Stack').fill(STACK)
  await expect(dialog.getByLabel('Symbolicated stack')).toContainText('at src/cart.ts:7:37')
  expect(seen.filter((r) => r.endsWith('/source-map'))).toHaveLength(1)
})

test('a release with no map says so and offers the command that stores one', async ({ page }) => {
  await open(page, screen('symbolicate-no-map'))
  const dialog = layer(page)
  await expect(dialog.getByText('No source map')).toBeVisible()
  await expect(dialog).toContainText('torq source-map upload')
  await expect(dialog.getByLabel('Stack')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Copy', exact: true })).toHaveAttribute('aria-disabled', 'true')
})

test('a map the server can’t send says so, and Try again loads it', async ({ page }) => {
  await open(page, screen('release-source-map'))
  let answers = 0
  await page.route(MAP_ROUTE, (route) => {
    answers += 1
    return answers === 1
      ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"internal"}' })
      : route.fulfill({ status: 200, contentType: 'application/gzip', body: MAP_GZIP })
  })
  await openFromMenu('symbolicate')(page)
  const dialog = layer(page)
  await expect(dialog.getByRole('alert')).toContainText('Couldn’t load the source map. The server answered with 503.')
  await dialog.getByRole('button', { name: 'Try again' }).click()
  await dialog.getByLabel('Stack').fill(STACK)
  await expect(dialog.getByLabel('Symbolicated stack')).toContainText('at src/cart.ts:7:37')
  await expect(dialog.getByRole('alert')).toHaveCount(0)
})

test('a body that is not a map says it can’t be read', async ({ page }) => {
  await open(page, screen('release-source-map'))
  await page.route(MAP_ROUTE, (route) =>
    route.fulfill({ status: 200, contentType: 'application/gzip', body: Buffer.from('not gzip') }),
  )
  await openFromMenu('symbolicate')(page)
  await expect(layer(page).getByRole('alert')).toHaveText('Couldn’t read the source map.')
})

test('a viewer can open it', async ({ page }) => {
  await open(page, { ...screen('release-source-map'), role: 'viewer' })
  await openFromMenu('symbolicate')(page)
  await expect(layer(page).getByLabel('Stack')).toBeVisible()
})

test('Escape closes it and focus returns to the … button', async ({ page }) => {
  await open(page, screen('release-source-map'))
  await openFromMenu('symbolicate')(page)
  await page.keyboard.press('Escape')
  await expect(layer(page)).toHaveCount(0)
  await expect(page.locator('[data-action="more"]:visible').first()).toBeFocused()
})
