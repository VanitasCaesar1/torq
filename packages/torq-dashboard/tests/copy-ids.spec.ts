/**
 * The copy button beside an id in a table (docs/designs/dashboard.md, "Numbers", Ids): hidden until the row is hovered
 * or has focus, reachable from the keyboard, and it copies the whole id and says "Copied". It reads the real server's
 * fixture: the channel table's release ids, and the audit table's.
 */
import { expect, test, type Page } from '@playwright/test'
import { IDS, SCREENS, open } from './screens'

const screen = (name: string) => SCREENS.find((s) => s.name === name)!
const phone = (page: Page) => (page.viewportSize()?.width ?? 1280) < 640
const toast = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text })
const NEW = 'Copy release id 01JG8Q2M…'

test('a channel table row shows its copy button on hover and on focus, and it is named for the id', async ({
  page,
}) => {
  test.skip(phone(page), 'A phone has cards, and the button is always shown under a touch pointer')
  await open(page, screen('channel'))
  const row = page.locator('tbody [data-slot="table-row"]').filter({ hasText: '01JG8Q2M…' })
  const button = row.getByRole('button', { name: NEW })
  await expect(button).toHaveCount(1)
  await expect(button).toHaveCSS('opacity', '0')
  await row.hover()
  await expect(button).toHaveCSS('opacity', '1')
  // Away from the row it hides again; with focus inside the row it shows, so the keyboard sees what it is on.
  await page.mouse.move(0, 0)
  await expect(button).toHaveCSS('opacity', '0')
  await button.focus()
  await expect(button).toHaveCSS('opacity', '1')
})

test('a project row has the button beside its release id, outside the row’s link', async ({ page }) => {
  test.skip(phone(page), 'A phone has cards, and the button is always shown under a touch pointer')
  await open(page, screen('projects'))
  const button = page.getByRole('button', { name: /^Copy release id / }).first()
  await expect(button).toHaveCSS('opacity', '0')
  await button.focus()
  await expect(button).toHaveCSS('opacity', '1')
  // It is not inside the row's link, so a click on it does not open the channel.
  await expect(page.locator('a [data-slot="copy-id"]')).toHaveCount(0)
  await button.click()
  await expect(page).toHaveURL(/\/$/)
})

test('Copy puts the whole id on the clipboard and shows Copied', async ({ page, browserName }) => {
  test.skip(phone(page), 'The channel table is cards on a phone')
  test.skip(browserName !== 'chromium', 'WebKit gives the clipboard to the page only on a real gesture')
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await open(page, screen('channel'))
  const row = page.locator('tbody [data-slot="table-row"]').filter({ hasText: '01JG8Q2M…' })
  await row.getByRole('button', { name: NEW }).focus()
  await page.keyboard.press('Enter')
  await expect(toast(page, 'Copied')).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(IDS.NEW)
})
