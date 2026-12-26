/**
 * The Announcements screens (docs/designs/dashboard.md, Screens → Announcements): the list and its two views, the form
 * with its limit row and its preview, Publish and End, Duplicate, the read-only page, the viewer's role and the
 * phone's layout. The API's announcement routes come from tests/announcements-mock.ts, which answers the way the server
 * does and keeps every request; the session and the projects are the fixture's. The preview is compared with the
 * values the SDK's banner draws from (`nitro-ui-torq/banner-style`).
 */
import { expect, test, type Locator, type Page } from '@playwright/test'
import { BANNER_STYLE } from 'nitro-ui-torq/banner-style'
import type { DashAnnouncement } from 'torq-protocol'
import { ANNOUNCEMENTS, mockAnnouncements, written, type AnnouncementsMock } from './announcements-mock'
import { NOW, ORIGIN, fixClock, layer, settle, signIn } from './screens'

const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1280) < 640
const confirm = (page: Page) => layer(page).locator('[data-slot="confirm"]')
const toast = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text })
const item = (page: Page, id: string) => page.locator(`[data-announcement="${id}"]:visible`)
const ids = (page: Page) =>
  page
    .locator('[data-announcement]:visible')
    .evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.announcement))

async function go(page: Page, path: string, role: 'owner' | 'viewer' = 'owner'): Promise<void> {
  await fixClock(page.context())
  await signIn(page.context(), role)
  await page.goto(`${ORIGIN}${path}`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
}

/** The preview's banner, and what the browser drew for each of its parts. */
const banner = (page: Page) => page.locator('[data-slot="banner"]:visible')
const styleOf = (locator: Locator) =>
  locator.evaluate((el) => {
    const s = getComputedStyle(el)
    return {
      fontSize: s.fontSize,
      lineHeight: s.lineHeight,
      fontWeight: s.fontWeight,
      color: s.color,
      background: s.backgroundColor,
      borderColor: s.borderTopColor,
      borderWidth: s.borderTopWidth,
      borderRadius: s.borderTopLeftRadius,
      paddingLeft: s.paddingLeft,
      width: s.width,
      height: s.height,
      marginTop: s.marginTop,
    }
  })

/** `#1C1F26` as the browser reports a colour. */
const rgb = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16)
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`
}

/** Fills the form's required fields. */
async function fill(page: Page, title = 'Maintenance tonight', body = 'The app is read-only for an hour.') {
  await page.getByLabel('Title', { exact: true }).fill(title)
  await page.getByLabel('Body', { exact: true }).fill(body)
}

const publishButton = (page: Page) => page.locator('[data-action="publish-announcement"]:visible')

test.describe('the list', () => {
  test('Current shows showing and scheduled announcements from every project, newest start first', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements')
    await expect(page.getByRole('heading', { name: 'Announcements', level: 1 })).toBeVisible()
    expect(await ids(page)).toEqual(['a-scheduled', 'a-showing', 'a-other', 'a-open'])

    await expect(item(page, 'a-scheduled')).toContainText('Holiday support hours')
    await expect(item(page, 'a-scheduled')).toContainText('Scheduled')
    await expect(item(page, 'a-scheduled')).toContainText('Everywhere')
    await expect(item(page, 'a-showing')).toContainText('Showing')
    await expect(item(page, 'a-showing')).toContainText('ios/production')
    await expect(item(page, 'a-open')).toContainText('From 1 Dec')
    await expect(item(page, 'a-open')).toContainText('android')
    await expect(item(page, 'a-other')).toContainText(/Other App|Other app notice/)
    await expect(page.getByRole('link', { name: 'Maintenance on Saturday' }).first()).toHaveAttribute(
      'href',
      '/announcements/a-showing',
    )
    // The page and the menu bar both name where the member is. Under 640 px the link is in the menu, which has its own test.
    if (!isPhone(page))
      await expect(
        page.locator('[data-slot="top-bar"]').getByRole('link', { name: 'Announcements' }).first(),
      ).toBeVisible()
    await expect(page).toHaveTitle(/^(\(\d+\) )?Announcements · Torq$/)
  })

  test('a row says where it shows and when', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements')
    const showing = item(page, 'a-showing')
    // 5 Dec to 6 Dec, with a visually hidden "to" for the arrow.
    await expect(showing).toContainText(/5 Dec\s*to\s*6 Dec|5 Dec.*6 Dec/)
    await expect(item(page, 'a-scheduled')).toContainText('24 Dec')
    if (!isPhone(page)) {
      await expect(showing).toContainText('Showing')
      await expect(item(page, 'a-open')).toContainText('2.3.0/12')
      await expect(item(page, 'a-showing')).toContainText('—')
      await expect(item(page, 'a-scheduled')).toContainText('Everywhere')
    }
  })

  test('Ended is its own view, in the address, newest end first, with no End in its menu', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements')
    await page.getByRole('radio', { name: 'Ended', exact: true }).click()
    await expect(page).toHaveURL(/\?show=ended/)
    await expect(item(page, 'a-ended-new')).toBeVisible()
    expect(await ids(page)).toEqual(['a-ended-new', 'a-ended-old'])
    await expect(item(page, 'a-ended-new')).toContainText('Ended')
    await item(page, 'a-ended-new').locator('[data-announcement-actions]').click()
    await expect(page.getByRole('menuitem', { name: 'Duplicate…' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'End announcement…' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    // The view is in the address, so a reload and Back keep it.
    await page.reload()
    await page.waitForSelector('h1')
    await expect(item(page, 'a-ended-new')).toBeVisible()
    await page.getByRole('radio', { name: 'Current', exact: true }).click()
    await expect(page).not.toHaveURL(/show=/)
    await expect(item(page, 'a-showing')).toBeVisible()
  })

  test('the switcher and ?appId= filter the list in place', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements?appId=other-app')
    expect(await ids(page)).toEqual(['a-other'])
    await page.getByRole('button', { name: /Other App, switch project/ }).click()
    await page.getByRole('menuitemradio', { name: /All projects/ }).click()
    await expect(page).not.toHaveURL(/appId=/)
    await expect(item(page, 'a-showing')).toBeVisible()
    await page.getByRole('button', { name: /All projects, switch project/ }).click()
    await page.getByRole('menuitemradio', { name: 'my-app' }).click()
    await expect(page).toHaveURL(/appId=my-app/)
    await expect.poll(() => ids(page)).toEqual(['a-scheduled', 'a-showing', 'a-open'])
  })

  test('pages by the API’s (time, id) cursor and shows each announcement once', async ({ page }) => {
    const many: DashAnnouncement[] = Array.from({ length: 60 }, (_, i) => ({
      ...ANNOUNCEMENTS[3]!,
      id: `e-${String(i).padStart(2, '0')}`,
      title: `Ended ${i}`,
      // Pairs share an end time, so the cursor's id breaks the tie.
      endsAt: `2026-11-${String(30 - Math.floor(i / 2)).padStart(2, '0')}T09:00:00.000Z`,
    }))
    const api = await mockAnnouncements(page, { announcements: many })
    await go(page, '/announcements?show=ended&appId=my-app')
    await expect(page.locator('[data-announcement]:visible')).toHaveCount(50)
    await page.getByRole('button', { name: 'Load more' }).click()
    await expect(page.locator('[data-announcement]:visible')).toHaveCount(60)
    await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0)
    const all = await ids(page)
    expect(new Set(all).size).toBe(60)
    expect(all).toEqual(
      many
        .map((a) => a.id)
        .sort((a, b) => {
          const x = many.find((m) => m.id === a)!.endsAt!
          const y = many.find((m) => m.id === b)!.endsAt!
          return y.localeCompare(x) || a.localeCompare(b)
        }),
    )
    const asks = api.lists()
    expect(asks).toHaveLength(2)
    expect(asks[0]!.get('before')).toBeNull()
    expect(asks[0]!.get('show')).toBe('ended')
    expect(asks[0]!.get('limit')).toBe('50')
    expect(asks[1]!.get('before')).toBeTruthy()
  })

  test('with no announcements Current says so and offers the form; Ended says no items match', async ({ page }) => {
    await mockAnnouncements(page, { announcements: [] })
    await go(page, '/announcements')
    await expect(page.getByRole('heading', { name: 'No announcements' })).toBeVisible()
    await page.locator('[data-action="new-announcement-empty"]').click()
    await expect(page).toHaveURL(/\/announcements\/new/)
    await page.goBack()
    await page.waitForSelector('h1')
    await page.getByRole('radio', { name: 'Ended', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'No items match' })).toBeVisible()
    await page.getByRole('button', { name: 'Clear filters' }).click()
    await expect(page).not.toHaveURL(/show=/)
    await expect(page.getByRole('heading', { name: 'No announcements' })).toBeVisible()
  })

  test('a failed load says so inside the panel, and Try again reads it again', async ({ page }) => {
    await mockAnnouncements(page)
    // The console reads a failed list again twice before it gives up, so the failure lasts until the test ends it.
    let broken = true
    await page.route('**/v1/dash/announcements?*', (route) =>
      broken
        ? route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'unavailable', message: 'the database is busy' }),
          })
        : route.fallback(),
    )
    await go(page, '/announcements?appId=my-app')
    await expect(page.getByText('Couldn’t load the announcements.')).toBeVisible()
    await expect(page.getByText('The database is busy')).toBeVisible()
    broken = false
    await page.getByRole('button', { name: 'Try again' }).click()
    await expect(item(page, 'a-showing')).toBeVisible()
  })
})

test.describe('roles', () => {
  test('a viewer sees New announcement… disabled with the reason, and the row menu off', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements', 'viewer')
    const button = page.locator('[data-action="new-announcement"]:visible')
    await expect(button).toHaveAttribute('aria-disabled', 'true')
    await expect(button).not.toHaveAttribute('href', /.+/)
    if (!isPhone(page)) {
      await button.hover()
      await expect(page.getByRole('tooltip').first()).toContainText('Releasers and owners can publish announcements.')
    }
    await item(page, 'a-showing').locator('[data-announcement-actions]').click()
    await expect(page.getByRole('menuitem', { name: 'Duplicate…' })).toHaveAttribute('aria-disabled', 'true')
    await expect(page.getByRole('menuitem', { name: 'End announcement…' })).toHaveAttribute('aria-disabled', 'true')
    await page.getByRole('menuitem', { name: 'End announcement…' }).click({ force: true })
    await expect(layer(page)).toHaveCount(0)
  })

  test('a viewer who opens the form’s address gets the 403 panel, and can still read an announcement', async ({
    page,
  }) => {
    const api = await mockAnnouncements(page)
    await go(page, '/announcements/new', 'viewer')
    await expect(page.getByRole('heading', { name: 'Your role can’t open this.' })).toBeVisible()
    await expect(page.getByText('Releasers and owners can publish announcements.')).toBeVisible()
    await expect(page.locator('[data-slot="empty"] svg.lucide-lock')).toHaveAttribute('width', '20')
    await expect(page.locator('[data-slot="empty"] svg.lucide-triangle-alert')).toHaveCount(0)
    await expect(page.getByLabel('Title', { exact: true })).toHaveCount(0)
    expect(written(api)).toEqual([])

    await page.goto(`${ORIGIN}/announcements/a-showing`)
    await page.waitForSelector('h1')
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Maintenance on Saturday')
    await expect(page.locator('[data-action="duplicate-announcement"]:visible')).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    await expect(page.locator('[data-action="end-announcement"]:visible')).toHaveAttribute('aria-disabled', 'true')
  })

  test('a releaser can publish', async ({ page }) => {
    // The fixture has no releaser session: the owner stands in, and the role rule is the viewer's (above).
    await mockAnnouncements(page)
    await go(page, '/announcements')
    await expect(page.locator('[data-action="new-announcement"]:visible')).not.toHaveAttribute('aria-disabled', 'true')
  })
})

test.describe('the form', () => {
  test('starts empty, with a start of now, and preselects the project from the switcher', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements/new?appId=other-app')
    await expect(page.getByRole('heading', { name: 'New announcement', level: 1 })).toBeVisible()
    await expect(page.getByLabel('Project', { exact: true })).toHaveValue('other-app')
    await expect(page.getByLabel('Title', { exact: true })).toHaveValue('')
    await expect(page.getByLabel('Starts')).toHaveValue('2026-12-05T12:00')
    await expect(page.getByLabel(/Ends/)).toHaveValue('')
    await expect(page.getByLabel('Platform')).toHaveValue('')
    await expect(page.getByLabel('Channel')).toHaveValue('')
    await expect(page.getByLabel(/Link/)).toHaveAttribute('inputmode', 'url')
    await expect(page.getByLabel(/Link/)).toHaveAttribute('placeholder', 'https://')
    await expect(page.getByText('Your local time.')).toBeVisible()
    await expect(page.getByText('Leave empty to show it until you end it.')).toBeVisible()
    await expect(page.getByText('Older binaries don’t get it. For example 2.3.0 or 2.3.0/41.')).toBeVisible()
    // The project's channels, once each.
    await page.getByLabel('Project', { exact: true }).selectOption('my-app')
    await expect(page.getByLabel('Channel').locator('option')).toHaveText(['Every channel', 'production', 'staging'])
  })

  test('the trail and the phone’s back link read Announcements and go back to the list', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements/new')
    if (isPhone(page)) {
      await page.getByRole('link', { name: 'Announcements' }).first().click()
    } else {
      await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Announcements' }).click()
    }
    await expect(page).toHaveURL(`${ORIGIN}/announcements`)
  })

  test('counts show from 70 characters in the title and 450 in the body', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements/new')
    const title = page.getByLabel('Title', { exact: true })
    await title.fill('x'.repeat(69))
    await expect(page.getByText(/^\d+ of 80$/)).toHaveCount(0)
    await title.fill('x'.repeat(74))
    await expect(page.getByText('74 of 80')).toBeVisible()
    await title.fill('x'.repeat(100))
    await expect(title).toHaveValue('x'.repeat(80))
    const body = page.getByLabel('Body', { exact: true })
    await body.fill('y'.repeat(449))
    await expect(page.getByText(/^\d+ of 500$/)).toHaveCount(0)
    await body.fill('y'.repeat(450))
    await expect(page.getByText('450 of 500')).toBeVisible()
  })

  test('checks a field when focus leaves it, and Publish… focuses the first one that is wrong', async ({ page }) => {
    const api = await mockAnnouncements(page)
    await go(page, '/announcements/new')
    await page.getByLabel('Title', { exact: true }).focus()
    await page.getByLabel('Body', { exact: true }).focus()
    await expect(page.getByText('Enter a title.')).toBeVisible()
    await expect(page.getByLabel('Title', { exact: true })).toHaveAttribute('aria-invalid', 'true')
    // It clears as soon as it holds.
    await page.getByLabel('Title', { exact: true }).fill('Hello')
    await expect(page.getByText('Enter a title.')).toHaveCount(0)

    await page.getByLabel(/Link/).fill('http://example.com')
    await page.getByLabel(/From binary version/).fill('v2')
    await page.getByLabel(/Ends/).fill('2026-12-05T11:00')
    await publishButton(page).click()
    await expect(page.getByText('Enter the text to show.')).toBeVisible()
    await expect(page.getByText('Use a link that starts with https://.')).toBeVisible()
    await expect(page.getByText('Use digits and dots, such as 2.3.0 or 2.3.0/41.')).toBeVisible()
    await expect(page.getByText('Choose a time after the start.')).toBeVisible()
    await expect(page.getByLabel('Body', { exact: true })).toBeFocused()
    await expect(layer(page)).toHaveCount(0)
    expect(written(api)).toEqual([])

    // An end after the start but already past is the server's rule too.
    await page.getByLabel(/Ends/).fill('2026-12-05T11:00')
    await page.getByLabel('Starts').fill('2026-12-04T09:00')
    await page.getByLabel(/Ends/).blur()
    await expect(page.getByText('Choose a time in the future.')).toBeVisible()
  })

  test('the limit row appears when three announcements already show on the target, and goes when they don’t', async ({
    page,
  }) => {
    const three = ['one', 'two', 'three'].map((n, i) => ({
      ...ANNOUNCEMENTS[1]!,
      id: `show-${n}`,
      title: `Showing ${n}`,
      startsAt: `2026-12-0${i + 1}T09:00:00.000Z`,
      endsAt: null,
    }))
    await mockAnnouncements(page, { announcements: three })
    await go(page, '/announcements/new?appId=my-app')
    const row = page.locator('[data-slot="limit-row"]')
    // Every platform and channel: the three all reach it.
    await expect(row).toBeVisible()
    await expect(row).toContainText('3 announcements already show everywhere.')
    await expect(row).toContainText('Devices get the newest 3, so the oldest stops showing.')
    await page.getByLabel('Platform').selectOption('ios')
    await page.getByLabel('Channel').selectOption('production')
    await expect(row).toContainText('3 announcements already show on ios/production.')
    await expect(row.locator('code')).toHaveText('ios/production')
    await page.getByLabel('Platform').selectOption('android')
    await expect(row).toHaveCount(0)
    await page.getByLabel('Platform').selectOption('ios')
    await expect(row).toBeVisible()
    await page.getByLabel('Project', { exact: true }).selectOption('other-app')
    await expect(row).toHaveCount(0)
  })

  test('two announcements showing is not enough for the limit row', async ({ page }) => {
    await mockAnnouncements(page, { announcements: ANNOUNCEMENTS.filter((a) => a.id !== 'a-open') })
    await go(page, '/announcements/new?appId=my-app')
    await expect(page.locator('[data-slot="limit-row"]')).toHaveCount(0)
  })
})

test.describe('the preview', () => {
  test('updates as you type, with placeholders while a field is empty', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements/new')
    const preview = page.locator('[data-slot="announcement-preview"]:visible')
    await expect(preview.getByText('Preview', { exact: true })).toBeVisible()
    await expect(preview.getByText('The SDK’s default banner. An app can draw its own.')).toBeVisible()
    await expect(banner(page).locator('[data-part="title"]')).toHaveText('Title')
    await expect(banner(page).locator('[data-part="body"]')).toHaveText('Body')
    await expect(banner(page).locator('[data-part="link"]')).toHaveCount(0)

    await page.getByLabel('Title', { exact: true }).fill('Maintenance tonight')
    await page.getByLabel('Body', { exact: true }).fill('The app is read-only for an hour.')
    await page.getByLabel(/Link/).fill('https://Status.Example.com:8443/path?x=1')
    await expect(banner(page).locator('[data-part="title"]')).toHaveText('Maintenance tonight')
    await expect(banner(page).locator('[data-part="body"]')).toHaveText('The app is read-only for an hour.')
    // The banner shows the link's host, as the SDK does.
    await expect(banner(page).locator('[data-part="link"]')).toHaveText('status.example.com')
    await page.getByLabel(/Link/).fill('http://example.com')
    await expect(banner(page).locator('[data-part="link"]')).toHaveCount(0)
  })

  test('draws from the SDK’s banner values: type, colours, radius, padding and the close target', async ({ page }) => {
    await mockAnnouncements(page)
    await page.emulateMedia({ colorScheme: 'light' })
    await go(page, '/announcements/new')
    await page.getByLabel('Title', { exact: true }).fill('Maintenance tonight')
    await page.getByLabel('Body', { exact: true }).fill('The app is read-only for an hour.')
    await page.getByLabel(/Link/).fill('https://example.com/status')
    const s = BANNER_STYLE

    const check = async (scheme: 'light' | 'dark') => {
      const c = s.colors[scheme]
      await expect(banner(page)).toHaveAttribute('data-scheme', scheme)
      const card = await styleOf(banner(page))
      expect(card.background).toBe(rgb(c.background))
      expect(card.borderColor).toBe(rgb(c.border))
      expect(card.borderWidth).toBe(`${s.borderWidth}px`)
      expect(card.borderRadius).toBe(`${s.radius}px`)
      expect(card.paddingLeft).toBe(`${s.paddingLeft}px`)
      for (const [part, text, color] of [
        ['title', s.title, c.title],
        ['body', s.body, c.body],
        ['link', s.link, c.link],
      ] as const) {
        const got = await styleOf(banner(page).locator(`[data-part="${part}"]`))
        expect(got.fontSize, part).toBe(`${text.fontSize}px`)
        expect(got.lineHeight, part).toBe(`${text.lineHeight}px`)
        expect(got.fontWeight, part).toBe(String(text.fontWeight))
        expect(got.color, part).toBe(rgb(color))
      }
      expect((await styleOf(banner(page).locator('[data-part="link"]'))).marginTop).toBe(`${s.linkMarginTop}px`)
      const close = await styleOf(banner(page).locator('[data-part="close"]'))
      expect(close.width).toBe(`${s.closeTarget}px`)
      expect(close.height).toBe(`${s.closeTarget}px`)
      expect(close.fontSize).toBe(`${s.closeGlyphSize}px`)
      expect(close.lineHeight).toBe(`${s.closeGlyphLineHeight}px`)
      expect(close.color).toBe(rgb(c.close))
      await expect(banner(page).locator('[data-part="close"]')).toHaveText(s.closeGlyph)
    }

    // It starts in the console's theme, and the toggle changes only the preview.
    await check('light')
    const toggle = page
      .locator('[data-slot="announcement-preview"]:visible')
      .getByRole('radiogroup', { name: 'Preview theme' })
    await toggle.getByRole('radio', { name: 'Dark' }).click()
    await check('dark')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    await toggle.getByRole('radio', { name: 'Light' }).click()
    await check('light')
  })

  test('the banner stops long text at the same lines the SDK does', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements/new')
    await page.getByLabel('Title', { exact: true }).fill('A long title '.repeat(6))
    await page.getByLabel('Body', { exact: true }).fill('A long body that goes on and on. '.repeat(14))
    const lineHeightOf = async (part: string) =>
      banner(page)
        .locator(`[data-part="${part}"]`)
        .evaluate((el) => Math.round(el.getBoundingClientRect().height))
    expect(await lineHeightOf('title')).toBe(BANNER_STYLE.title.lineHeight * BANNER_STYLE.title.maxLines)
    expect(await lineHeightOf('body')).toBe(BANNER_STYLE.body.lineHeight * BANNER_STYLE.body.maxLines)
  })

  test('starts in the console’s dark theme when that is the theme', async ({ page }) => {
    await mockAnnouncements(page)
    await page.emulateMedia({ colorScheme: 'dark' })
    await go(page, '/announcements/new')
    await expect(banner(page)).toHaveAttribute('data-scheme', 'dark')
    expect((await styleOf(banner(page))).background).toBe(rgb(BANNER_STYLE.colors.dark.background))
  })
})

test.describe('Publish', () => {
  async function ready(page: Page, api: AnnouncementsMock) {
    void api
    await go(page, '/announcements/new?appId=my-app')
    await fill(page)
    await page.getByLabel('Platform').selectOption('ios')
    await page.getByLabel('Channel').selectOption('production')
  }

  test('asks who is affected, waits for the server, then goes to the list with a toast', async ({ page }) => {
    const api = await mockAnnouncements(page)
    await ready(page, api)
    await page.getByLabel(/Ends/).fill('2026-12-06T14:00')
    await page.getByLabel('Starts').fill('2026-12-05T14:00')
    await publishButton(page).click()

    await expect(layer(page).getByRole('heading', { name: 'Publish announcement?' })).toBeVisible()
    await expect(layer(page).locator('[data-slot="dialog-target"]')).toHaveText(/^my-app\s*·\s*ios\/production$/)
    await expect(layer(page)).toContainText(
      'Apps on ios/production show it after their next launch, from 5 Dec, 14:00 until 6 Dec, 14:00.',
    )
    await expect(layer(page)).toContainText('Apps built with an older SDK ignore it.')
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
    // Nothing has been sent: the form only asked.
    expect(written(api)).toEqual([])

    const release = api.hold('publish')
    await confirm(page).click()
    await expect(confirm(page)).toContainText('Publishing…')
    await expect(confirm(page)).toHaveAttribute('aria-busy', 'true')
    // Still on the form, with the dialog open, until the server has answered.
    await page.waitForTimeout(300)
    await expect(layer(page)).toBeVisible()
    await expect(page).toHaveURL(/\/announcements\/new/)
    release()
    await expect(toast(page, 'Announcement published.')).toBeVisible()
    await expect(page).toHaveURL(`${ORIGIN}/announcements?appId=my-app`)
    expect(written(api)).toEqual([
      {
        method: 'POST',
        path: '/v1/dash/announcements',
        body: {
          appId: 'my-app',
          title: 'Maintenance tonight',
          body: 'The app is read-only for an hour.',
          platform: 'ios',
          channel: 'production',
          startsAt: '2026-12-05T14:00:00.000Z',
          endsAt: '2026-12-06T14:00:00.000Z',
        },
      },
    ])
    await expect(page.locator('[data-announcement="a-new-1"]:visible')).toContainText('Maintenance tonight')
  })

  test('says "until you end it" for an open end, and what an older binary gets', async ({ page }) => {
    const api = await mockAnnouncements(page)
    await go(page, '/announcements/new')
    await fill(page)
    await page.getByLabel(/From binary version/).fill('2.3.0')
    await publishButton(page).click()
    await expect(layer(page).locator('[data-slot="dialog-target"]')).toHaveText(/^my-app\s*·\s*everywhere$/)
    await expect(layer(page)).toContainText(
      'Apps everywhere show it after their next launch, from 5 Dec, 12:00 until you end it.',
    )
    await expect(layer(page)).toContainText('Binaries older than 2.3.0 don’t get it.')
    await layer(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(layer(page)).toHaveCount(0)
    expect(written(api)).toEqual([])
    // Cancel keeps what was typed.
    await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Maintenance tonight')
    await expect(publishButton(page)).toBeFocused()
  })

  test('a server error keeps the dialog open with the reason, and Try again sends it again', async ({ page }) => {
    const api = await mockAnnouncements(page)
    api.fail.publish = 503
    await ready(page, api)
    await publishButton(page).click()
    await confirm(page).click()
    await expect(layer(page).getByRole('alert')).toContainText('Couldn’t publish. The database is busy.')
    await expect(confirm(page)).toContainText('Try again')
    await expect(page).toHaveURL(/\/announcements\/new/)
    await confirm(page).click()
    await expect(toast(page, 'Announcement published.')).toBeVisible()
    await expect(page).toHaveURL(/\/announcements\?appId=my-app/)
    expect(written(api)).toHaveLength(2)
  })

  test('the server’s own refusal is shown as the reason', async ({ page }) => {
    const api = await mockAnnouncements(page)
    await go(page, '/announcements/new')
    await fill(page)
    // An end the form lets through (the browser's clock says it is ahead) but the server's clock refuses.
    await page.getByLabel(/Ends/).fill('2026-12-05T12:30')
    await page.route('**/v1/dash/announcements', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'invalid_request', message: 'endsAt must be after startsAt and after now' }),
          })
        : route.fallback(),
    )
    await publishButton(page).click()
    await confirm(page).click()
    await expect(layer(page).getByRole('alert')).toContainText(
      'Couldn’t publish. EndsAt must be after startsAt and after now.',
    )
    void api
  })

  test('the preview and the form can be changed behind the dialog only after it closes', async ({ page }) => {
    const api = await mockAnnouncements(page)
    await ready(page, api)
    await publishButton(page).click()
    await expect(layer(page)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(layer(page)).toHaveCount(0)
    await page.getByLabel('Title', { exact: true }).fill('A new title')
    await publishButton(page).click()
    await confirm(page).click()
    await expect(toast(page, 'Announcement published.')).toBeVisible()
    expect((written(api)[0]!.body as { title: string }).title).toBe('A new title')
  })
})

test.describe('End', () => {
  test('from the list: says which announcement, waits, then it moves to Ended', async ({ page }) => {
    const api = await mockAnnouncements(page)
    await go(page, '/announcements?appId=my-app')
    await item(page, 'a-showing').locator('[data-announcement-actions]').click()
    await page.getByRole('menuitem', { name: 'End announcement…' }).click()
    await expect(layer(page).getByRole('heading', { name: 'End announcement?' })).toBeVisible()
    await expect(layer(page).locator('[data-slot="dialog-target"]')).toHaveText(/^my-app\s*·\s*ios\/production$/)
    await expect(layer(page)).toContainText('“Maintenance on Saturday” stops showing after each app’s next launch.')
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
    // Ending is the safe move, so the button is the blue primary.
    await expect(confirm(page)).toHaveClass(/bg-primary/)

    const release = api.hold('end')
    await confirm(page).click()
    await expect(confirm(page)).toContainText('Ending…')
    await page.waitForTimeout(300)
    await expect(layer(page)).toBeVisible()
    await expect(item(page, 'a-showing')).toBeVisible()
    release()
    await expect(toast(page, 'Announcement ended.')).toBeVisible()
    await expect(item(page, 'a-showing')).toHaveCount(0)
    expect(written(api)).toEqual([{ method: 'POST', path: '/v1/dash/announcements/a-showing/end', body: {} }])
    await page.getByRole('radio', { name: 'Ended', exact: true }).click()
    await expect.poll(async () => (await ids(page))[0]).toBe('a-showing')
    await expect(item(page, 'a-showing')).toContainText('Ended')
  })

  test('Cancel and Escape end nothing', async ({ page }) => {
    const api = await mockAnnouncements(page)
    await go(page, '/announcements?appId=my-app')
    await item(page, 'a-open').locator('[data-announcement-actions]').click()
    await page.getByRole('menuitem', { name: 'End announcement…' }).click()
    await layer(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(layer(page)).toHaveCount(0)
    await item(page, 'a-open').locator('[data-announcement-actions]').click()
    await page.getByRole('menuitem', { name: 'End announcement…' }).click()
    await page.keyboard.press('Escape')
    await expect(layer(page)).toHaveCount(0)
    expect(written(api)).toEqual([])
  })

  test('a failure keeps the dialog with the reason; an announcement that already ended says so', async ({ page }) => {
    const api = await mockAnnouncements(page)
    await go(page, '/announcements?appId=my-app')
    await item(page, 'a-showing').locator('[data-announcement-actions]').click()
    await page.getByRole('menuitem', { name: 'End announcement…' }).click()
    api.fail.end = 503
    await confirm(page).click()
    await expect(layer(page).getByRole('alert')).toContainText('Couldn’t end. The database is busy.')
    // Someone else ended it meanwhile: the server says 409.
    api.announcements.find((a) => a.id === 'a-showing')!.endsAt = NOW
    await confirm(page).click()
    await expect(toast(page, 'This announcement has already ended.')).toBeVisible()
    await expect(layer(page)).toHaveCount(0)
    await expect(item(page, 'a-showing')).toHaveCount(0)
  })

  test('from the read-only page: the state changes in place', async ({ page }) => {
    const api = await mockAnnouncements(page)
    await go(page, '/announcements/a-showing')
    await page.locator('[data-action="end-announcement"]:visible').click()
    await confirm(page).click()
    await expect(toast(page, 'Announcement ended.')).toBeVisible()
    await expect(page).toHaveURL(`${ORIGIN}/announcements/a-showing`)
    await expect(page.locator('h1')).toContainText('Ended')
    await expect(page.locator('[data-action="end-announcement"]:visible')).toHaveCount(0)
    expect(written(api)).toHaveLength(1)
  })
})

test.describe('Duplicate', () => {
  test('from the list’s menu fills the form with the announcement’s values and a start of now', async ({ page }) => {
    const api = await mockAnnouncements(page)
    await go(page, '/announcements?appId=my-app')
    await item(page, 'a-open').locator('[data-announcement-actions]').click()
    await page.getByRole('menuitem', { name: 'Duplicate…' }).click()
    await expect(page).toHaveURL(`${ORIGIN}/announcements/new?from=a-open`)
    await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Update for faster launches')
    await expect(page.getByLabel('Body', { exact: true })).toHaveValue(
      'Version 2.3.0 starts up twice as fast. Update from the store when you can.',
    )
    await expect(page.getByLabel(/Link/)).toHaveValue('https://example.com/changelog')
    await expect(page.getByLabel('Platform')).toHaveValue('android')
    await expect(page.getByLabel('Channel')).toHaveValue('')
    await expect(page.getByLabel(/From binary version/)).toHaveValue('2.3.0/12')
    await expect(page.getByLabel('Starts')).toHaveValue('2026-12-05T12:00')
    await expect(page.getByLabel(/Ends/)).toHaveValue('')
    // The preview already shows it.
    await expect(banner(page).locator('[data-part="title"]')).toHaveText('Update for faster launches')
    await expect(banner(page).locator('[data-part="link"]')).toHaveText('example.com')
    expect(written(api)).toEqual([])
    await publishButton(page).click()
    await confirm(page).click()
    await expect(toast(page, 'Announcement published.')).toBeVisible()
    const body = written(api)[0]!.body as Record<string, unknown>
    expect(body).toMatchObject({
      appId: 'my-app',
      title: 'Update for faster launches',
      platform: 'android',
      minBinaryVersion: '2.3.0/12',
    })
    expect(body.endsAt).toBeUndefined()
  })

  test('from the read-only page, and an unknown source is a 404', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements/a-ended-new')
    await page.locator('[data-action="duplicate-announcement"]:visible').click()
    await expect(page).toHaveURL(`${ORIGIN}/announcements/new?from=a-ended-new`)
    await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Welcome to the new settings')
    await page.goto(`${ORIGIN}/announcements/new?from=nope`)
    await expect(page.getByRole('heading', { name: 'Nothing at this address' })).toBeVisible()
  })
})

test.describe('one announcement', () => {
  test('is read-only: its fields, who published it and when, and the preview', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements/a-open')
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Update for faster launches')
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Showing')
    const details = page.locator('[data-slot="announcement-details"]')
    await expect(details).toContainText('my-app')
    await expect(details).toContainText('android')
    await expect(details).toContainText('2.3.0/12')
    await expect(details).toContainText('1 Dec, 09:00')
    await expect(details).toContainText('When you end it')
    await expect(details).toContainText('Version 2.3.0 starts up twice as fast.')
    await expect(details.getByRole('link', { name: 'https://example.com/changelog' })).toHaveAttribute(
      'rel',
      'noreferrer',
    )
    await expect(details).toContainText('Sam Rivera')
    await expect(details).toContainText('4 days ago')
    await expect(details.locator('input, textarea, select')).toHaveCount(0)
    await expect(banner(page).locator('[data-part="title"]')).toHaveText('Update for faster launches')
    await expect(banner(page).locator('[data-part="link"]')).toHaveText('example.com')
  })

  test('an ended announcement has no End button, and a removed author is named so', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements/a-ended-old')
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Ended')
    await expect(page.locator('[data-action="end-announcement"]:visible')).toHaveCount(0)
    await expect(page.locator('[data-action="duplicate-announcement"]:visible')).toBeVisible()
    await expect(page.locator('[data-slot="announcement-details"]')).toContainText('A removed member')
    await expect(page.locator('[data-slot="announcement-details"]')).toContainText('Every platform, staging')
  })

  test('an address that names nothing is the 404', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements/does-not-exist')
    await expect(page.getByRole('heading', { name: 'Nothing at this address' })).toBeVisible()
  })

  test('a failed read says so inside the page', async ({ page }) => {
    await mockAnnouncements(page)
    let broken = true
    await page.route('**/v1/dash/announcements/a-open', (route) =>
      broken
        ? route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'unavailable', message: 'the database is busy' }),
          })
        : route.fallback(),
    )
    await go(page, '/announcements/a-open')
    await expect(page.getByText('Couldn’t load this announcement.')).toBeVisible()
    broken = false
    await page.getByRole('button', { name: 'Try again' }).click()
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Update for faster launches')
  })

  test('the list’s links keep its view for the way back', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements?show=ended')
    await page.getByRole('link', { name: 'Welcome to the new settings' }).first().click()
    await expect(page).toHaveURL(/\/announcements\/a-ended-new\?show=ended/)
    if (isPhone(page)) await page.getByRole('link', { name: 'Announcements' }).first().click()
    else await page.goBack()
    await expect(page.getByRole('radio', { name: 'Ended', exact: true })).toBeChecked()
  })
})

test.describe('the phone', () => {
  test.beforeEach(({}, info) => test.skip(!info.project.name.includes('phone'), 'a phone layout'))

  test('rows are two-line cards, the menu has its Announcements row, and the filter and button share a line', async ({
    page,
  }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements')
    const card = item(page, 'a-showing')
    await expect(card).toContainText('Maintenance on Saturday')
    await expect(card).toContainText('Showing')
    await expect(card.locator('p')).toContainText('ios/production')
    await expect(card.locator('p')).toContainText('5 Dec')
    expect(await page.locator('table:visible').count()).toBe(0)
    const filter = page.getByRole('radiogroup', { name: 'Show' }).locator('visible=true')
    const button = page.locator('[data-action="new-announcement"]:visible')
    const [f, b] = await Promise.all([filter.boundingBox(), button.boundingBox()])
    expect(Math.abs(f!.y - b!.y)).toBeLessThan(12)
    await page.getByRole('button', { name: 'Open menu' }).click()
    await expect(page.getByRole('link', { name: 'Announcements' }).last()).toHaveAttribute('aria-current', 'page')
  })

  test('the form’s buttons are full width, 44 px, stacked with Publish… last; the preview follows Body', async ({
    page,
  }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements/new')
    const cancel = page.locator('[data-action="cancel-announcement"]')
    const publish = publishButton(page)
    const [c, p] = await Promise.all([cancel.boundingBox(), publish.boundingBox()])
    expect(c!.height).toBeGreaterThanOrEqual(44)
    expect(p!.height).toBeGreaterThanOrEqual(44)
    expect(Math.round(c!.width)).toBe(Math.round(p!.width))
    expect(p!.y).toBeGreaterThan(c!.y)
    const body = await page.getByLabel('Body', { exact: true }).boundingBox()
    const preview = await page.locator('[data-slot="announcement-preview"]:visible').boundingBox()
    const link = await page.getByLabel(/Link/).boundingBox()
    expect(preview!.y).toBeGreaterThan(body!.y)
    expect(preview!.y).toBeLessThan(link!.y)
    // Nothing scrolls sideways.
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    ).toBe(true)
  })

  test('the dialog is a sheet', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements/new')
    await fill(page)
    await publishButton(page).click()
    await expect(layer(page)).toBeVisible()
    await expect(layer(page).getByRole('heading', { name: 'Publish announcement?' })).toBeVisible()
    const box = await layer(page).boundingBox()
    const viewport = page.viewportSize()!
    expect(Math.round(box!.width)).toBe(viewport.width)
    expect(box!.y + box!.height).toBeGreaterThan(viewport.height - 2)
  })
})

test.describe('the desktop', () => {
  test.beforeEach(({}, info) => test.skip(info.project.name.includes('phone'), 'a desktop layout'))

  test('the form is 480 px with a 320 px preview beside it, sticky at 72 px', async ({ page }) => {
    await mockAnnouncements(page)
    // A short window, so the page has room to scroll.
    await page.setViewportSize({ width: 1280, height: 560 })
    await go(page, '/announcements/new')
    const title = await page.getByLabel('Title', { exact: true }).boundingBox()
    const preview = await page.locator('[data-slot="announcement-preview"]:visible').boundingBox()
    expect(Math.round(title!.width)).toBe(480)
    expect(Math.round(preview!.width)).toBe(320)
    expect(Math.round(preview!.x - (title!.x + title!.width))).toBe(48)
    await page.evaluate(() => window.scrollTo(0, 300))
    await page.waitForTimeout(200)
    const stuck = await page.locator('[data-slot="announcement-preview"]:visible').boundingBox()
    expect(Math.round(stuck!.y)).toBe(72)
    // The stage is 288 × 180.
    const stage = await page.locator('[data-slot="preview-stage"]:visible').boundingBox()
    expect(Math.round(stage!.width)).toBe(288)
    expect(Math.round(stage!.height)).toBe(180)
  })

  test('under 1,024 px the preview follows the Body field', async ({ page }) => {
    await mockAnnouncements(page)
    await page.setViewportSize({ width: 900, height: 900 })
    await go(page, '/announcements/new')
    const body = await page.getByLabel('Body', { exact: true }).boundingBox()
    const preview = await page.locator('[data-slot="announcement-preview"]:visible').boundingBox()
    const link = await page.getByLabel(/Link/).boundingBox()
    expect(preview!.y).toBeGreaterThan(body!.y)
    expect(preview!.y).toBeLessThan(link!.y)
  })

  test('the Announcements link is in the top bar, current on every announcement page', async ({ page }) => {
    await mockAnnouncements(page)
    await go(page, '/announcements/a-showing')
    await expect(
      page.locator('[data-slot="top-bar"] nav[aria-label="Main"]').getByRole('link', { name: 'Announcements' }),
    ).toHaveAttribute('aria-current', 'page')
  })
})
