import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'

const themes = ['light', 'dark'] as const

async function openKit(page: Page, theme: (typeof themes)[number]) {
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
  await page.goto('/_kit')
  await page.waitForSelector('h1')
  await page.evaluate(() => document.fonts.ready)
  // The Region demo swaps after a delay; let it settle before the picture.
  await page.waitForTimeout(1600)
}

for (const theme of themes) {
  test(`kit, ${theme}`, async ({ page }) => {
    await openKit(page, theme)
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    await expect(page).toHaveScreenshot(`kit-${theme}.png`, { fullPage: true })
  })

  test(`kit has no axe violations, ${theme}`, async ({ page }) => {
    await openKit(page, theme)
    // label-content-name-mismatch is off: the account button shows the member's initials in an aria-hidden circle and is
    // named "Account". The initials are decoration, not a visible label, but axe counts them as one.
    const result = await new AxeBuilder({ page }).disableRules(['label-content-name-mismatch']).analyze()
    expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
  })
}

test('the page does not scroll sideways at 320 px', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 })
  await openKit(page, 'light')
  const sideways = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  )
  expect(sideways).toBe(false)
})

test('under reduced motion the dialog fades and does not move', async ({ page }) => {
  await openKit(page, 'light')
  await page.getByRole('button', { name: 'Dialog', exact: true }).click()
  const names = await page.evaluate(() => document.getAnimations().map((a) => (a as CSSAnimation).animationName))
  expect(names.length).toBeGreaterThan(0)
  expect(names.join(' ')).not.toMatch(/scale|translate|rise/)
})
