/**
 * The Feedback page and the report detail (docs/designs/dashboard.md, Screens → Feedback and the report detail). They
 * write to the fixture's database (a reply, an erase), so each test starts from `resetDb()`. The screenshot is an
 * object in R2 that the fixture can't hold, so its route is answered with a generated image (tests/report-mock.ts).
 */
import { expect, test, type Page } from '@playwright/test'
import { mockFeedbackSettings } from './feedback-mock'
import { resetDb } from './fixtures/reset'
import { interceptWrite, mockScreenshot } from './report-mock'
import { IDS, LONG_REPLY, NOW, ORIGIN, fixClock, layer, mock, settle, signIn, still } from './screens'

const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1280) < 640
const isWide = (page: Page) => (page.viewportSize()?.width ?? 1280) >= 1024

async function go(page: Page, path: string, role: 'owner' | 'viewer' = 'owner'): Promise<void> {
  await fixClock(page.context())
  await signIn(page.context(), role)
  await mockScreenshot(page)
  await page.goto(`${ORIGIN}${path}`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
}

const headers = { 'x-torq': '1', 'x-torq-now': NOW, origin: ORIGIN, 'content-type': 'application/json' }
const rows = (page: Page) => page.locator('[data-slot="item-row"]')
const toasts = (page: Page) => page.locator('[data-slot="toast"]')
const toastText = (page: Page, text: string | RegExp) => toasts(page).filter({ hasText: text })
const messages = (page: Page) => page.locator('[data-slot="message"]')
const replyBox = (page: Page) => page.getByLabel('Reply', { exact: true })
const sendButton = (page: Page) => page.locator('[data-action="send-reply"]')

/** What the server holds for the report. */
async function stored(page: Page) {
  const response = await page.request.get(`${ORIGIN}/v1/dash/items/my-app/9`, { headers })
  return {
    status: response.status(),
    body: (await response.json()) as { item?: { state: string }; messages?: { author: string; body: string }[] },
  }
}

/** Opens the item's `…` menu, chooses a row and waits for what it opens: a press on a sheet that still moves can miss. */
async function menu(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'More', exact: true }).click()
  await page.getByRole('menuitem', { name }).click()
  await still(page)
}

test.beforeEach(() => resetDb())
test.afterAll(() => resetDb())

test.describe('the page', () => {
  test('lists the reports with the platform in a tag, and the top bar says where you are', async ({ page }) => {
    await go(page, '/feedback')
    await expect(page.getByRole('heading', { level: 1, name: 'Feedback' })).toBeVisible()
    await expect(page).toHaveTitle(/Feedback · Torq$/)
    await expect(rows(page)).toHaveCount(1)
    const row = rows(page).first()
    await expect(row).toHaveAttribute('data-key', 'my-app/9')
    await expect(row).toContainText('The settings screen freezes after the update')
    await expect(row).toContainText('#9')
    await expect(row.locator('[data-slot="platform-tag"]')).toHaveText('ios')
    if (!isPhone(page)) {
      const link = page.locator('[data-slot="top-bar"] nav[aria-label="Main"] a', { hasText: 'Feedback' })
      await expect(link).toHaveAttribute('aria-current', 'page')
      await expect(link).toHaveAttribute('href', '/feedback')
    }
  })

  test('from 1,024 px the first report is open beside the list; under it the report is its own page', async ({
    page,
  }) => {
    await go(page, '/feedback')
    if (isWide(page)) {
      await expect(page.locator('[data-slot="item-detail"]')).toContainText('The settings screen freezes')
    } else {
      await expect(page.locator('[data-slot="item-detail"]')).toHaveCount(0)
      await rows(page).first().click()
      await expect(page).toHaveURL(/\/feedback\/my-app\/9$/)
      await expect(page.locator('[data-slot="item-detail"]')).toBeVisible()
      await expect(page.getByRole('link', { name: 'Feedback' }).first()).toBeVisible()
    }
  })

  test('Open, Mine and Resolved are in the address, and the toggle keeps the project', async ({ page }) => {
    await go(page, '/feedback')
    const show = (name: string) => page.getByRole('radio', { name, exact: true })
    await show('Mine').click()
    await expect(page).toHaveURL(/\/feedback\?show=mine$/)
    await expect(page.getByRole('heading', { name: 'No items match' })).toBeVisible()
    await show('Resolved').click()
    await expect(page).toHaveURL(/\?show=resolved/)
    await expect(page.getByRole('heading', { name: 'No items match' })).toBeVisible()
    await show('Open').click()
    await expect(page).not.toHaveURL(/show=/)
    await expect(rows(page)).toHaveCount(1)
  })

  test('Clear filters goes back to Open', async ({ page }) => {
    await go(page, '/feedback?show=resolved')
    await page.getByRole('button', { name: 'Clear filters' }).click()
    await expect(page).not.toHaveURL(/show=/)
    await expect(rows(page)).toHaveCount(1)
  })

  test('a resolved report moves from Open to Resolved, and Reopen brings it back', async ({ page }) => {
    await go(page, '/feedback/my-app/9')
    await page.locator('[data-item-action="resolve"]:visible').click()
    await expect(toastText(page, 'Resolved #9.')).toBeVisible()
    await expect.poll(async () => (await stored(page)).body.item?.state).toBe('resolved')
    await page.goto(`${ORIGIN}/feedback?show=resolved`)
    await expect(rows(page)).toHaveCount(1)
    await expect(rows(page).first()).toHaveAttribute('data-key', 'my-app/9')
    await go(page, '/feedback/my-app/9?show=resolved')
    await page.locator('[data-item-action="reopen"]:visible').click()
    await expect.poll(async () => (await stored(page)).body.item?.state).toBe('open')
    await page.goto(`${ORIGIN}/feedback`)
    await expect(rows(page)).toHaveCount(1)
  })

  test('with feedback off for every project, an owner is told so and can open the project settings', async ({
    page,
  }) => {
    await mock(page, '**/v1/dash/items?*', { status: 200, contentType: 'application/json', body: '{"items":[]}' })
    await go(page, '/feedback')
    await expect(page.getByRole('heading', { name: 'Feedback is off' })).toBeVisible()
    await expect(page.getByText('Torq.sendFeedback()')).toBeVisible()
    await page.getByRole('button', { name: 'Open project settings' }).click()
    await expect(page).toHaveURL(/\/settings\/projects$/)
  })

  test('with feedback off, a viewer is told an owner can turn it on, with no button', async ({ page }) => {
    await mock(page, '**/v1/dash/items?*', { status: 200, contentType: 'application/json', body: '{"items":[]}' })
    await go(page, '/feedback', 'viewer')
    await expect(page.getByRole('heading', { name: 'Feedback is off' })).toBeVisible()
    await expect(page.getByText('An owner can turn it on in Settings.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Open project settings' })).toHaveCount(0)
  })

  test('with feedback on and no reports, it says no reports yet', async ({ page }) => {
    await mockFeedbackSettings(page)
    await mock(page, '**/v1/dash/items?*', { status: 200, contentType: 'application/json', body: '{"items":[]}' })
    await go(page, '/feedback')
    await expect(page.getByRole('heading', { name: 'No reports yet' })).toBeVisible()
    await expect(page.getByText('Reports appear when app users send feedback from the app.')).toBeVisible()
  })

  test('an address for a report that isn’t there says so', async ({ page }) => {
    await go(page, '/feedback/my-app/999')
    await expect(page.getByRole('heading', { name: 'No such item' })).toBeVisible()
  })
})

test.describe('a report', () => {
  test('shows the thread, the screenshot and the device fields', async ({ page }) => {
    await go(page, '/feedback/my-app/9')
    const detail = page.locator('[data-slot="item-detail"]')
    await expect(detail.getByText('Report', { exact: true })).toBeVisible()
    await expect(detail.getByText('#9', { exact: true })).toBeVisible()
    // The thread: the app user's words, then the team's reply, with the replier's name.
    await expect(messages(page)).toHaveCount(2)
    await expect(messages(page).nth(0)).toHaveAttribute('data-from', 'app-user')
    await expect(messages(page).nth(0)).toContainText('App user')
    await expect(messages(page).nth(0)).toContainText('The settings screen freezes for a few seconds')
    await expect(messages(page).nth(1)).toHaveAttribute('data-from', 'team')
    await expect(messages(page).nth(1)).toContainText('Sam Rivera')
    await expect(messages(page).nth(1)).toContainText('Thanks. We can see it on the staging build')
    // The fields.
    const fields = page.locator('[data-slot="device-fields"]')
    const value = (term: string) => fields.locator(`dt:text-is("${term}") + dd`)
    await expect(value('Channel')).toHaveText('ios/staging')
    await expect(value('Binary')).toHaveText('2.3.0/41')
    await expect(value('Release').getByRole('link')).toHaveAttribute('href', `/r/${IDS.STAGING}`)
    await expect(value('Release')).toHaveText(`${IDS.STAGING.slice(0, 8)}…`)
    await expect(value('Screen')).toHaveText('Settings')
    await expect(value('Device')).toHaveText('iPhone 17 · iOS 19.2')
    await expect(value('Locale')).toHaveText('en-GB')
    await expect(value('Email').getByRole('link')).toHaveAttribute('href', 'mailto:jo@example.com')
    await expect(value('Install').locator('[data-slot="install-id"]')).toHaveText('install-…')
    await expect(value('Install').getByRole('button', { name: 'Copy install id' })).toBeVisible()
  })

  test('the screenshot keeps its shape within 240 px beside the thread and 320 px under 1,024 px', async ({ page }) => {
    await go(page, '/feedback/my-app/9')
    const shot = page.getByRole('button', { name: 'Open screenshot' })
    await expect(shot).toBeVisible()
    await expect.poll(() => shot.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(390)
    const box = (await shot.boundingBox())!
    expect(box.height).toBeLessThanOrEqual(360.5)
    expect(box.width).toBeLessThanOrEqual((isWide(page) ? 240 : 320) + 0.5)
    expect(box.width / box.height).toBeCloseTo(390 / 844, 1)
    await expect(shot.locator('img')).toHaveAttribute('loading', 'lazy')
    await expect(shot.locator('img')).toHaveAttribute('decoding', 'async')
    // From 1,024 px the thread is on the left and the screenshot beside it; under it they stack.
    const first = (await messages(page).first().boundingBox())!
    if (isWide(page)) expect(box.x).toBeGreaterThan(first.x + first.width - 1)
    else expect(box.y).toBeGreaterThan(first.y)
  })

  test('beside the list, the report’s pane fades at the bottom while there is more below the fold', async ({
    page,
  }) => {
    test.skip(!isWide(page), 'the split view starts at 1,024 px')
    await go(page, '/feedback/my-app/9')
    const pane = page.locator('[data-slot="inbox-split"] > div').last()
    const fade = pane.locator('[data-slot="scroll-fade"]')
    // At 800 px the device fields run past the fold, under the screenshot.
    await expect(fade).toHaveAttribute('data-more', 'true')
    await pane.evaluate((el) => el.scrollTo({ top: el.scrollHeight }))
    await expect(fade).not.toHaveAttribute('data-more')
    await expect(page.getByText('Install', { exact: true })).toBeInViewport()
  })

  test('the lightbox closes with Escape, with a click outside and with its button', async ({ page }) => {
    await go(page, '/feedback/my-app/9')
    const shot = page.getByRole('button', { name: 'Open screenshot' })
    const lightbox = page.locator('[data-slot="lightbox"]')
    await shot.click()
    await expect(lightbox.locator('img')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(lightbox).toHaveCount(0)
    await shot.click()
    await expect(lightbox).toBeVisible()
    await page.mouse.click(2, 2)
    await expect(lightbox).toHaveCount(0)
    await shot.click()
    await page.locator('[data-slot="lightbox-close"]').click()
    await expect(lightbox).toHaveCount(0)
    // Focus returns to the screenshot.
    await expect(shot).toBeFocused()
  })

  test('is the same report in the inbox', async ({ page }) => {
    await go(page, '/inbox/my-app/9')
    await expect(messages(page)).toHaveCount(2)
    await expect(replyBox(page)).toBeVisible()
  })

  test('a report without a screenshot has no screenshot button', async ({ page }) => {
    // The report's own answer, with no screenshot: the fields stay, and so does the thread.
    await page.route('**/v1/dash/items/my-app/9', async (route) => {
      const response = await route.fetch()
      const body = (await response.json()) as { feedback: { hasScreenshot: boolean } }
      body.feedback.hasScreenshot = false
      await route.fulfill({ response, json: body })
    })
    await go(page, '/feedback/my-app/9')
    await expect(page.locator('[data-slot="device-fields"]')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Open screenshot' })).toHaveCount(0)
  })
})

test.describe('the reply box', () => {
  test('sends once the server has the reply, then the message joins the thread and the box clears', async ({
    page,
  }) => {
    const write = await interceptWrite(page, /\/v1\/dash\/items\/my-app\/9\/messages$/, 'POST')
    await go(page, '/feedback/my-app/9')
    await expect(sendButton(page)).toHaveAttribute('aria-disabled', 'true')
    const release = write.hold()
    await replyBox(page).fill('A fix is on its way.\nThanks for the report.')
    await expect(sendButton(page)).not.toHaveAttribute('aria-disabled', 'true')
    await sendButton(page).click()
    // It waits for the server: the button says so, the thread has not grown, and the text is still there.
    await expect(sendButton(page)).toHaveAttribute('aria-busy', 'true')
    await expect(sendButton(page)).toContainText('Sending…')
    await expect(messages(page)).toHaveCount(2)
    await expect(replyBox(page)).toHaveValue('A fix is on its way.\nThanks for the report.')
    release()
    await expect(messages(page)).toHaveCount(3)
    await expect(replyBox(page)).toHaveValue('')
    await expect(messages(page).nth(2)).toContainText('Sam Rivera')
    await expect(messages(page).nth(2)).toContainText('A fix is on its way.')
    await expect(sendButton(page)).not.toHaveAttribute('aria-busy', 'true')
    // No toast: the thread is the feedback.
    await expect(toasts(page)).toHaveCount(0)
    expect(write.calls).toHaveLength(1)
    expect(write.calls[0]!.body).toEqual({ body: 'A fix is on its way.\nThanks for the report.' })
    // The server holds it, and the audit log says so.
    const { body } = await stored(page)
    expect(body.messages?.map((m) => m.author)).toEqual(['app-user', 'user:u-sam', 'user:u-sam'])
    const audit = await page.request.get(`${ORIGIN}/v1/dash/audit?limit=5`, { headers })
    expect(JSON.stringify(await audit.json())).toContain('item.reply')
  })

  test('keeps its text when the server refuses, says why above the button, and can try again', async ({ page }) => {
    const write = await interceptWrite(page, /\/v1\/dash\/items\/my-app\/9\/messages$/, 'POST')
    await go(page, '/feedback/my-app/9')
    write.fail(503)
    await replyBox(page).fill('Please try the latest build.')
    await sendButton(page).click()
    const alert = page.locator('[data-slot="reply"] [role="alert"]')
    await expect(alert).toHaveText('Couldn’t send. The database is busy.')
    await expect(replyBox(page)).toHaveValue('Please try the latest build.')
    await expect(messages(page)).toHaveCount(2)
    expect((await stored(page)).body.messages).toHaveLength(2)
    // The row sits above the button.
    const row = (await alert.boundingBox())!
    const button = (await sendButton(page).boundingBox())!
    expect(row.y + row.height).toBeLessThanOrEqual(button.y)
    await sendButton(page).click()
    await expect(messages(page)).toHaveCount(3)
    await expect(alert).toHaveCount(0)
    await expect(replyBox(page)).toHaveValue('')
  })

  test('Cmd or Ctrl and Enter send; an empty box sends nothing', async ({ page }) => {
    const write = await interceptWrite(page, /\/v1\/dash\/items\/my-app\/9\/messages$/, 'POST')
    await go(page, '/feedback/my-app/9')
    await replyBox(page).focus()
    await page.keyboard.press('ControlOrMeta+Enter')
    await sendButton(page).click({ force: true })
    expect(write.calls).toHaveLength(0)
    await replyBox(page).fill('Sent from the keyboard.')
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect(messages(page)).toHaveCount(3)
    expect(write.calls).toHaveLength(1)
  })

  test('shows a count from 3,800 characters', async ({ page }) => {
    await go(page, '/feedback/my-app/9')
    await replyBox(page).fill(LONG_REPLY.slice(0, 3799))
    await expect(page.locator('[data-slot="reply-count"]')).toHaveCount(0)
    await replyBox(page).fill(LONG_REPLY)
    await expect(page.locator('[data-slot="reply-count"]')).toHaveText('3,812 of 4,000')
    // The box grows with its text, to 240 px, then scrolls.
    const height = (await replyBox(page).boundingBox())!.height
    expect(height).toBeGreaterThan(80)
    expect(height).toBeLessThanOrEqual(240.5)
  })

  test('is disabled for a viewer, who is told who can reply', async ({ page }) => {
    await go(page, '/feedback/my-app/9', 'viewer')
    await expect(replyBox(page)).toBeDisabled()
    await expect(sendButton(page)).toHaveAttribute('aria-disabled', 'true')
    await expect(page.getByText('The app user reads this in the app. Nothing is emailed.')).toBeVisible()
    if (!isPhone(page)) {
      await replyBox(page).hover({ force: true })
      await expect(page.getByRole('tooltip').first()).toHaveText('Releasers and owners can reply.')
    }
  })
})

test.describe('export and erase', () => {
  test('a viewer’s menu has Assign and Tag only', async ({ page }) => {
    await go(page, '/feedback/my-app/9', 'viewer')
    await page.getByRole('button', { name: 'More', exact: true }).click()
    await expect(page.getByRole('menuitem')).toHaveText(['Assign…', 'Tag…'])
  })

  test('an owner’s menu adds Export report and Erase this install', async ({ page }) => {
    await go(page, '/feedback/my-app/9')
    await page.getByRole('button', { name: 'More', exact: true }).click()
    await expect(page.getByRole('menuitem')).toHaveText(['Assign…', 'Tag…', 'Export report', 'Erase this install…'])
  })

  test('Export report downloads torq-report-<app>-<number>.json, with no toast', async ({ page }) => {
    await go(page, '/feedback/my-app/9')
    const download = page.waitForEvent('download')
    await menu(page, 'Export report')
    const file = await download
    expect(file.suggestedFilename()).toBe('torq-report-my-app-9.json')
    const text = await (await import('node:fs/promises')).readFile((await file.path())!, 'utf8')
    const saved = JSON.parse(text) as { item: { number: number }; feedback: { installId: string }; messages: unknown[] }
    expect(saved.item.number).toBe(9)
    expect(saved.feedback.installId).toBe('install-screens-1')
    expect(saved.messages).toHaveLength(2)
    await expect(toasts(page)).toHaveCount(0)
  })

  test('a failed export is an error toast with the server’s reason', async ({ page }) => {
    const write = await interceptWrite(page, /\/v1\/dash\/feedback\/my-app\/9\/export$/, 'GET')
    await go(page, '/feedback/my-app/9')
    write.fail(503)
    await menu(page, 'Export report')
    await expect(toastText(page, 'Couldn’t export #9. The database is busy.')).toBeVisible()
  })

  test('Erase this install starts on Cancel, and Cancel erases nothing', async ({ page }) => {
    await go(page, '/feedback/my-app/9')
    await menu(page, 'Erase this install…')
    const dialog = layer(page)
    await expect(dialog.getByRole('heading', { name: 'Erase this install?' })).toBeVisible()
    await expect(dialog.locator('[data-slot="dialog-target"]')).toHaveText('install-…·my-app')
    await expect(dialog).toContainText(
      'Deletes every report this install sent to my-app, with its messages, tags and screenshots. This can’t be undone.',
    )
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await expect(dialog.locator('[data-slot="confirm"]')).toContainText('Erase install')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
    expect((await stored(page)).status).toBe(200)
  })

  test('Erase install waits for the server, goes back to the list, and says how many reports went', async ({
    page,
  }) => {
    const write = await interceptWrite(page, /\/v1\/dash\/feedback\?/, 'DELETE')
    await go(page, '/feedback/my-app/9')
    await menu(page, 'Erase this install…')
    const dialog = layer(page)
    const release = write.hold()
    await dialog.locator('[data-slot="confirm"]').click()
    // `Erasing…` is always in the button, out of sight, so its text alone does not say that it is busy.
    await expect(dialog.locator('[data-slot="confirm"]')).toHaveAttribute('aria-busy', 'true')
    await expect(page).toHaveURL(/\/feedback\/my-app\/9/)
    release()
    await expect(toastText(page, 'Erased 1 report.')).toBeVisible()
    await expect(page).toHaveURL(/\/feedback$/)
    await expect(dialog).toHaveCount(0)
    await expect(rows(page)).toHaveCount(0)
    expect(write.calls[0]!.path).toContain('appId=my-app&installId=install-screens-1')
    expect((await stored(page)).status).toBe(404)
    // The audit log has it.
    const audit = await page.request.get(`${ORIGIN}/v1/dash/audit?limit=5`, { headers })
    expect(JSON.stringify(await audit.json())).toContain('feedback.erased')
    await page.goto(`${ORIGIN}/settings/audit`)
    await expect(page.getByText('Erased an install’s reports (1)').locator('visible=true').first()).toBeVisible()
  })

  test('a refused erase keeps the dialog, says why, and can be tried again', async ({ page }) => {
    const write = await interceptWrite(page, /\/v1\/dash\/feedback\?/, 'DELETE')
    await go(page, '/feedback/my-app/9')
    await menu(page, 'Erase this install…')
    const dialog = layer(page)
    write.fail(503)
    await dialog.locator('[data-slot="confirm"]').click()
    await expect(dialog.getByRole('alert')).toHaveText('Couldn’t erase. The database is busy.')
    await expect(dialog.locator('[data-slot="confirm"]')).toContainText('Try again')
    expect((await stored(page)).status).toBe(200)
    await dialog.locator('[data-slot="confirm"]').click()
    await expect(toastText(page, 'Erased 1 report.')).toBeVisible()
    expect((await stored(page)).status).toBe(404)
  })
})
