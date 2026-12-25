import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { SCREENS, open } from './screens'

const themes = ['light', 'dark'] as const

// Every test here only reads the fixture and none needs another to have run, so `--shard` may cut inside this file
// (CI shards the run). Without this a file is one unit, and this one holds most of the tests.
test.describe.configure({ mode: 'parallel' })

// The mockups' pictures, in WebKit at 375 and 1,280 px, in both themes: every screen and its empty and error states.
for (const screen of SCREENS) {
  const phoneOnly = (info: { project: { name: string } }) => {
    test.skip(screen.phoneOnly === true && !info.project.name.includes('phone'), 'a phone screen')
    test.skip(screen.desktopOnly === true && info.project.name.includes('phone'), 'a desktop screen')
  }

  for (const theme of themes) {
    // One load for both, because loading is most of a test's time. The picture is a soft check, so axe still runs when it
    // differs and a run reports both.
    const checks = screen.noAxe === true ? 'the picture (axe is off)' : 'the picture, and no axe violations'
    test(`${screen.name}, ${theme}: ${checks}`, async ({ page }, info) => {
      phoneOnly(info)
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await open(page, screen)
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      await expect.soft(page).toHaveScreenshot(`${screen.name}-${theme}.png`, { fullPage: true })
      if (screen.noAxe === true) return
      // label-content-name-mismatch is off: the account button shows initials in an aria-hidden circle and is named
      // "Account". The initials are decoration, not a visible label, but axe counts them as one.
      const result = await new AxeBuilder({ page }).disableRules(['label-content-name-mismatch']).analyze()
      expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
    })
  }

  test(`${screen.name} does not scroll sideways at 320 px`, async ({ page }, info) => {
    phoneOnly(info)
    await page.setViewportSize({ width: 320, height: 700 })
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
    await open(page, screen)
    const sideways = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    )
    expect(sideways).toBe(false)
  })
}
