/**
 * Settings → Alerts (docs/designs/dashboard.md, Settings → Notifications; PR 16 and 17's console half). Most tests
 * read the API from tests/alerts-mock.ts, which answers the way the server does, keeps every request and can hold
 * a write, so a test can look at the page while the server is still thinking. The last ones use the real server for what
 * it decides itself: who can open the section, and what a change leaves in the database and the audit log. Every link,
 * address and secret in the tests is made up, and the tests look for each one where it must not be.
 */
import { expect, test, type Locator, type Page } from '@playwright/test'
import { resetDb, sql } from './fixtures/reset'
import { FAKE_HOOK, FAKE_SECRET, TARGETS, WITH_UNDELIVERED, mockAlerts, written } from './alerts-mock'
import { NOW, ORIGIN, fixClock, layer, settle, signIn } from './screens'

const confirm = (page: Page) => layer(page).locator('[data-slot="confirm"]')
const toast = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text })
/** What a member sees: the table row on a desktop, the card on a phone. */
const row = (page: Page, id: string): Locator => page.locator(`[data-target="${id}"]:visible`)
const toggle = (page: Page, id: string) => page.locator(`[data-target-switch="${id}"]:visible`)
const sendTest = (page: Page, id: string) => page.locator(`[data-target-test="${id}"]:visible`)
const menu = (page: Page, id: string) => page.locator(`[data-target-actions="${id}"]:visible`)
const undelivered = (page: Page, id: string) => row(page, id).locator('[data-slot="undelivered"]')
const sendAgain = (page: Page) => page.getByRole('menuitem', { name: 'Send again' })
const headerAdd = (page: Page) => page.locator('[data-action="add-target"]:visible')
const phone = (page: Page) => (page.viewportSize()?.width ?? 1280) < 640

async function go(page: Page, role: 'owner' | 'viewer' = 'owner'): Promise<void> {
  await fixClock(page.context())
  await signIn(page.context(), role)
  await page.goto(`${ORIGIN}/settings/alerts`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
}

/** Opens the add dialog and picks a kind. */
async function openAdd(page: Page, kind?: 'Slack' | 'Discord' | 'Webhook' | 'Email'): Promise<void> {
  await headerAdd(page).click()
  await expect(layer(page).getByRole('heading', { name: 'Add target' })).toBeVisible()
  if (kind) await layer(page).getByRole('radio', { name: kind }).click()
}

/** Closes "Target added" the way a member does: `Done`, once its tap guard has passed. */
async function finish(page: Page): Promise<void> {
  await page.waitForTimeout(500)
  await confirm(page).click()
  await expect(layer(page)).toHaveCount(0)
}

/** The page, its storage and its console, which must hold none of the `secrets`. */
async function expectNowhere(page: Page, logged: string[], secrets: string[]): Promise<void> {
  const html = await page.content()
  const stored = await page.evaluate(() =>
    JSON.stringify([
      Object.entries(localStorage),
      Object.entries(sessionStorage),
      document.cookie,
      performance.getEntriesByType('resource').map((entry) => entry.name),
    ]),
  )
  for (const secret of secrets) {
    expect(html).not.toContain(secret)
    expect(stored).not.toContain(secret)
    expect(logged.join('\n')).not.toContain(secret)
  }
}

test.describe('with the API mocked', () => {
  test('lists each target with its kind, what it sends and its last failure, and shows no link', async ({ page }) => {
    await mockAlerts(page)
    await go(page)
    await expect(page.getByRole('heading', { name: 'Alerts', exact: true })).toBeVisible()
    await expect(row(page, 'tgt-releases')).toContainText('#releases')
    await expect(row(page, 'tgt-releases')).toContainText('Slack')
    await expect(row(page, 'tgt-releases')).toContainText(/Alerts(?! and)/)
    await expect(row(page, 'tgt-oncall')).toContainText('Email')
    await expect(row(page, 'tgt-oncall')).toContainText('Alerts and reports')
    await expect(row(page, 'tgt-ops')).toContainText('Discord')
    await expect(row(page, 'tgt-ops')).toContainText('Feedback reports')
    await expect(row(page, 'tgt-pager')).toContainText('Webhook')
    await expect(toggle(page, 'tgt-releases')).toBeChecked()
    await expect(toggle(page, 'tgt-ops')).not.toBeChecked()
    await expect(toggle(page, 'tgt-ops')).toHaveAccessibleName('On for Ops Discord')
    await expect(page.getByText('Reminders show in the inbox only.')).toBeVisible()
    // A target that is off stays in the table, in muted type.
    await expect(row(page, 'tgt-ops')).toHaveAttribute('data-off', 'true')
    await expect(row(page, 'tgt-releases')).not.toHaveAttribute('data-off', 'true')
  })

  test('Last delivery is empty until a target fails, then says "Failing." with the time and the error', async ({
    page,
  }) => {
    await mockAlerts(page)
    await go(page)
    await expect(row(page, 'tgt-releases').locator('[data-slot="last-delivery"]')).toHaveCount(0)
    const failing = row(page, 'tgt-oncall').locator('[data-slot="last-delivery"]')
    await expect(failing).toHaveText('Failing. Last error 10:42: http_500')
    // There is no count: the API has none to give.
    await expect(failing).not.toContainText(/\d+ times/)
    if (!phone(page)) {
      // One line with an ellipsis, and the full text in a tooltip.
      await failing.hover()
      await expect(page.getByRole('tooltip').filter({ hasText: 'Failing. Last error 10:42: http_500' })).toBeVisible()
    }
  })

  test('no link, address or secret is in the page', async ({ page }) => {
    await mockAlerts(page)
    await go(page)
    const html = await page.content()
    expect(html).not.toMatch(/https:\/\/hooks\./)
    expect(html).not.toContain('whsec_')
  })

  test('Add target… adds a Slack target, checks the link when focus leaves it, and keeps no link', async ({ page }) => {
    const api = await mockAlerts(page)
    const logged: string[] = []
    page.on('console', (message) => logged.push(message.text()))
    await go(page)
    await openAdd(page)
    // The first kind is chosen, with its words.
    await expect(layer(page).getByRole('radio', { name: 'Slack' })).toBeChecked()
    await expect(layer(page).getByLabel('Webhook URL')).toHaveAttribute('inputmode', 'url')
    await expect(layer(page).getByRole('checkbox', { name: 'Alerts' })).toBeChecked()
    await expect(layer(page).getByRole('checkbox', { name: 'Feedback reports' })).not.toBeChecked()

    await layer(page).getByLabel('Name').fill('  #deploys  ')
    await layer(page).getByLabel('Webhook URL').fill('http://hooks.example.com/x')
    await layer(page).getByLabel('Name').click()
    await expect(layer(page).getByText('Use a link that starts with https://.')).toBeVisible()
    await expect(layer(page).getByLabel('Webhook URL')).toHaveAttribute('aria-invalid', 'true')
    await expect(layer(page).getByLabel('Webhook URL')).toHaveAccessibleDescription(
      'Use a link that starts with https://.',
    )
    expect(written(api)).toHaveLength(0)

    await layer(page).getByLabel('Webhook URL').fill(FAKE_HOOK)
    await expect(layer(page).getByText('Use a link that starts with https://.')).toHaveCount(0)
    await confirm(page).click()
    await expect(toast(page, 'Target added.')).toBeVisible()
    await expect(layer(page)).toHaveCount(0)
    expect(written(api)).toEqual([
      {
        method: 'POST',
        path: '/v1/dash/alert-targets',
        body: { kind: 'slack', name: '#deploys', url: FAKE_HOOK, severities: ['alert'] },
      },
    ])
    await expect(row(page, 'tgt-new-1')).toContainText('#deploys')
    await expectNowhere(page, logged, [FAKE_HOOK])
    const list = await page.evaluate(async () => (await fetch('/v1/dash/alert-targets')).text())
    expect(list).not.toContain('FAKE0fake1')
  })

  test('Add target… sends both kinds of message when both are checked, for Discord', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    await openAdd(page, 'Discord')
    await layer(page).getByLabel('Name').fill('Ops room')
    await layer(page).getByLabel('Webhook URL').fill('https://discord.example.com/api/webhooks/1/FAKE')
    await layer(page).getByRole('checkbox', { name: 'Feedback reports' }).click()
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)
    expect(written(api)[0]!.body).toMatchObject({ kind: 'discord', severities: ['alert', 'report'] })
    await expect(row(page, 'tgt-new-1')).toContainText('Alerts and reports')
  })

  test('Add target… adds an Email target: addresses, the limit of 5, and the Resend key help', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    await openAdd(page, 'Email')
    await expect(layer(page).getByLabel('Webhook URL')).toHaveCount(0)
    await expect(layer(page).getByLabel('Addresses')).toBeVisible()
    await expect(layer(page).getByText('Up to 5, separated by commas.')).toBeVisible()
    await expect(layer(page).getByText('Email needs a Resend key.')).toBeVisible()
    await expect(layer(page).locator('[data-slot="command-chip"]')).toContainText('torq console email')

    await layer(page).getByLabel('Name').fill('Release team')
    const six = 'a@example.com, b@example.com, c@example.com, d@example.com, e@example.com, f@example.com'
    await layer(page).getByLabel('Addresses').fill(six)
    await layer(page).getByLabel('Name').click()
    await expect(layer(page).getByText('Enter 1 to 5 email addresses.')).toBeVisible()
    await confirm(page).click()
    expect(written(api)).toHaveLength(0)
    await expect(layer(page).getByLabel('Addresses')).toBeFocused()

    // A word that isn't an address is wrong too; the same address twice counts once.
    await layer(page).getByLabel('Addresses').fill('sam@example')
    await layer(page).getByLabel('Name').click()
    await expect(layer(page).getByText('Enter 1 to 5 email addresses.')).toBeVisible()
    await layer(page).getByLabel('Addresses').fill('sam@example.com, SAM@example.com , priya@example.com,')
    await expect(layer(page).getByText('Enter 1 to 5 email addresses.')).toHaveCount(0)
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)
    expect(written(api)[0]!.body).toEqual({
      kind: 'email',
      name: 'Release team',
      addresses: ['sam@example.com', 'priya@example.com'],
      severities: ['alert'],
    })
    // The row shows the name and kind, never the addresses.
    await expect(row(page, 'tgt-new-1')).toContainText('Email')
    expect(await row(page, 'tgt-new-1').textContent()).not.toContain('sam@example.com')
  })

  test('a Webhook shows its secret once; Escape and a click outside keep it open, and Done removes it', async ({
    page,
  }) => {
    const api = await mockAlerts(page)
    const logged: string[] = []
    page.on('console', (message) => logged.push(message.text()))
    page.on('pageerror', (error) => logged.push(error.message))
    await go(page)
    await openAdd(page, 'Webhook')
    await layer(page).getByLabel('Name').fill('CI hook')
    await layer(page).getByLabel('Webhook URL').fill('https://ci.example.com/hooks/FAKE0fake1')
    await confirm(page).click()
    await expect(layer(page).getByRole('heading', { name: 'Target added' })).toBeVisible()
    expect(written(api)[0]!.body).toMatchObject({ kind: 'webhook', name: 'CI hook' })

    await expect(layer(page).getByLabel('Secret')).toHaveValue(FAKE_SECRET)
    await expect(layer(page).getByRole('button', { name: 'Copy secret' })).toBeVisible()
    await expect(layer(page).locator('p').filter({ hasText: 'Shown once.' })).toHaveText(
      'Shown once. Use it to check the X-Torq-Signature header.',
    )
    // The one button is Done.
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toHaveCount(0)

    // Escape and a click outside do nothing in this state.
    await page.keyboard.press('Escape')
    await page.mouse.click(2, 2)
    await page.waitForTimeout(300)
    await expect(layer(page).getByLabel('Secret')).toHaveValue(FAKE_SECRET)

    await finish(page)
    await expect(row(page, 'tgt-new-1')).toContainText('CI hook')
    await expectNowhere(page, logged, [FAKE_SECRET, 'FAKE0fake1FAKE2'])
    const list = await page.evaluate(async () => (await fetch('/v1/dash/alert-targets')).text())
    expect(list).not.toContain('FAKE0fake1')

    // The next dialog starts from the form, with nothing in it.
    await headerAdd(page).click()
    await expect(layer(page).getByLabel('Name')).toHaveValue('')
    await expect(layer(page).getByLabel('Secret')).toHaveCount(0)
  })

  test('Copy secret puts the secret on the clipboard', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'WebKit gives the clipboard to the page only on a real gesture')
    await mockAlerts(page)
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await go(page)
    await openAdd(page, 'Webhook')
    await layer(page).getByLabel('Name').fill('CI hook')
    await layer(page).getByLabel('Webhook URL').fill('https://ci.example.com/hooks/x')
    await confirm(page).click()
    await layer(page).getByRole('button', { name: 'Copy secret' }).click()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(FAKE_SECRET)
  })

  test('"Choose at least one." when both Sends boxes are off, and nothing is sent', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    await openAdd(page)
    await layer(page).getByLabel('Name').fill('#deploys')
    await layer(page).getByLabel('Webhook URL').fill('https://hooks.example.com/x')
    await layer(page).getByRole('checkbox', { name: 'Alerts' }).click()
    await expect(layer(page).getByText('Choose at least one.')).toBeVisible()
    await confirm(page).click()
    expect(written(api)).toHaveLength(0)
    await layer(page).getByRole('checkbox', { name: 'Feedback reports' }).click()
    await expect(layer(page).getByText('Choose at least one.')).toHaveCount(0)
  })

  test('an empty name is refused in the dialog', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    await openAdd(page)
    await layer(page).getByLabel('Webhook URL').fill('https://hooks.example.com/x')
    await confirm(page).click()
    await expect(layer(page).getByText('Enter a name.')).toBeVisible()
    await expect(layer(page).getByLabel('Name')).toBeFocused()
    expect(written(api)).toHaveLength(0)
  })

  test('an add the server refuses keeps the form, says why, and can be sent again', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    api.fail.create = 503
    await openAdd(page)
    await layer(page).getByLabel('Name').fill('#deploys')
    await layer(page).getByLabel('Webhook URL').fill('https://hooks.example.com/x')
    await confirm(page).click()
    await expect(layer(page).getByRole('alert')).toContainText('Couldn’t add the target. The database is busy.')
    await expect(layer(page).getByLabel('Name')).toHaveValue('#deploys')
    await expect(confirm(page)).toContainText('Try again')
    await confirm(page).click()
    await expect(toast(page, 'Target added.')).toBeVisible()
    expect(written(api)).toHaveLength(2)
  })

  test('the On switch moves at once, saves in the background, and has no toast', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    const release = api.hold('patch')
    await toggle(page, 'tgt-releases').click()
    // The server hasn't answered, and the switch already shows the change.
    await expect(toggle(page, 'tgt-releases')).not.toBeChecked()
    await expect(row(page, 'tgt-releases')).toHaveAttribute('data-off', 'true')
    release()
    await expect.poll(() => written(api).length).toBe(1)
    expect(written(api)[0]).toEqual({
      method: 'PATCH',
      path: '/v1/dash/alert-targets/tgt-releases',
      body: { enabled: false },
    })
    await page.waitForTimeout(400)
    await expect(toast(page, /.+/)).toHaveCount(0)
    await expect(toggle(page, 'tgt-releases')).not.toBeChecked()
    // And back on.
    await toggle(page, 'tgt-releases').click()
    await expect(toggle(page, 'tgt-releases')).toBeChecked()
    await expect.poll(() => written(api).length).toBe(2)
  })

  test('if saving the switch fails, it goes back and an error toast says what didn’t save', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    api.fail.patch = 503
    await toggle(page, 'tgt-releases').click()
    await expect(toast(page, 'Couldn’t update #releases. The database is busy.')).toBeVisible()
    await expect(toggle(page, 'tgt-releases')).toBeChecked()
    await expect(row(page, 'tgt-releases')).not.toHaveAttribute('data-off', 'true')
  })

  test('two quick changes of one switch reach the server in order and end where the member left it', async ({
    page,
  }) => {
    const api = await mockAlerts(page)
    await go(page)
    await toggle(page, 'tgt-releases').click()
    await toggle(page, 'tgt-releases').click()
    await expect(toggle(page, 'tgt-releases')).toBeChecked()
    await expect.poll(() => written(api).length).toBe(2)
    expect(written(api).map((c) => (c.body as { enabled: boolean }).enabled)).toEqual([false, true])
    await page.waitForTimeout(300)
    await expect(toggle(page, 'tgt-releases')).toBeChecked()
  })

  test('Change what it sends… starts from what the target sends, and Save waits for a change', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    await menu(page, 'tgt-releases').click()
    await page.getByRole('menuitem', { name: 'Change what it sends…' }).click()
    await expect(layer(page).getByRole('heading', { name: 'What #releases sends' })).toBeVisible()
    await expect(layer(page).getByRole('checkbox', { name: 'Alerts' })).toBeChecked()
    await expect(layer(page).getByRole('checkbox', { name: 'Feedback reports' })).not.toBeChecked()
    await expect(confirm(page)).toContainText('Save')
    await expect(confirm(page)).toHaveAttribute('aria-disabled', 'true')
    // Nothing about the link or the name can be edited here.
    await expect(layer(page).getByRole('textbox')).toHaveCount(0)

    await layer(page).getByRole('checkbox', { name: 'Feedback reports' }).click()
    await expect(confirm(page)).not.toHaveAttribute('aria-disabled', 'true')
    await confirm(page).click()
    await expect(toast(page, 'Target updated.')).toBeVisible()
    await expect(layer(page)).toHaveCount(0)
    expect(written(api)).toEqual([
      { method: 'PATCH', path: '/v1/dash/alert-targets/tgt-releases', body: { severities: ['alert', 'report'] } },
    ])
    await expect(row(page, 'tgt-releases')).toContainText('Alerts and reports')
    await expect(menu(page, 'tgt-releases')).toBeFocused()
  })

  test('Change what it sends… refuses both boxes off, and Cancel changes nothing', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    await menu(page, 'tgt-oncall').click()
    await page.getByRole('menuitem', { name: 'Change what it sends…' }).click()
    await layer(page).getByRole('checkbox', { name: 'Alerts' }).click()
    await layer(page).getByRole('checkbox', { name: 'Feedback reports' }).click()
    await expect(layer(page).getByText('Choose at least one.')).toBeVisible()
    await confirm(page).click()
    expect(written(api)).toHaveLength(0)
    await layer(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(layer(page)).toHaveCount(0)
    expect(written(api)).toHaveLength(0)
    await expect(row(page, 'tgt-oncall')).toContainText('Alerts and reports')
  })

  test('a change the server refuses stays in the dialog and can be sent again', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    await menu(page, 'tgt-releases').click()
    await page.getByRole('menuitem', { name: 'Change what it sends…' }).click()
    await layer(page).getByRole('checkbox', { name: 'Feedback reports' }).click()
    api.fail.patch = 503
    await confirm(page).click()
    await expect(layer(page).getByRole('alert')).toContainText('Couldn’t update the target. The database is busy.')
    await expect(confirm(page)).toContainText('Try again')
    await confirm(page).click()
    await expect(toast(page, 'Target updated.')).toBeVisible()
  })

  test('Send test says "Sending…", then names the target; it works on a switched-off one too', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    const release = api.hold('test')
    await sendTest(page, 'tgt-releases').click()
    await expect(sendTest(page, 'tgt-releases')).toHaveAttribute('aria-busy', 'true')
    await expect(sendTest(page, 'tgt-releases')).toContainText('Sending…')
    // A second press while it is in flight sends nothing.
    await sendTest(page, 'tgt-releases').click({ force: true })
    release()
    await expect(toast(page, 'Test sent to #releases.')).toBeVisible()
    await expect(sendTest(page, 'tgt-releases')).not.toHaveAttribute('aria-busy', 'true')
    expect(written(api)).toEqual([{ method: 'POST', path: '/v1/dash/alert-targets/tgt-releases/test', body: null }])

    await sendTest(page, 'tgt-ops').click()
    await expect(toast(page, 'Test sent to Ops Discord.')).toBeVisible()
  })

  test('a test the other side refuses shows the API’s message in an error toast', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    api.fail.test = 502
    await sendTest(page, 'tgt-releases').click()
    await expect(toast(page, 'Couldn’t send the test. The target did not take the message: http_500.')).toBeVisible()
    await expect(sendTest(page, 'tgt-releases')).not.toHaveAttribute('aria-busy', 'true')
  })

  test('Last delivery adds "3 not delivered" after the last error, or shows it alone, and says nothing when there are none', async ({
    page,
  }) => {
    await mockAlerts(page, { targets: WITH_UNDELIVERED })
    await go(page)
    // Alone: no error, so no triangle and no "Failing."
    await expect(undelivered(page, 'tgt-releases')).toContainText('3 not delivered')
    await expect(undelivered(page, 'tgt-releases').locator('.num')).toHaveText('3')
    await expect(row(page, 'tgt-releases').locator('[data-slot="last-delivery"]')).toHaveCount(0)
    // The sentence is read out, with the number in it.
    await expect(undelivered(page, 'tgt-releases')).toContainText('3 messages in the last 7 days were not delivered.')
    // After the error, one message reads in the singular. The error keeps its own line, text and ellipsis.
    await expect(row(page, 'tgt-oncall').locator('[data-slot="last-delivery"]')).toHaveText(
      'Failing. Last error 10:42: http_500',
    )
    await expect(undelivered(page, 'tgt-oncall')).toContainText('1 not delivered')
    await expect(undelivered(page, 'tgt-oncall')).toContainText('1 message in the last 7 days was not delivered.')
    const error = await row(page, 'tgt-oncall').locator('[data-slot="last-delivery"]').boundingBox()
    const count = await undelivered(page, 'tgt-oncall').boundingBox()
    if (!phone(page)) expect(count!.x).toBeGreaterThan(error!.x + error!.width - 1)
    // A target that is off still says so, and one with none says nothing.
    await expect(undelivered(page, 'tgt-ops')).toContainText('2 not delivered')
    await expect(undelivered(page, 'tgt-pager')).toHaveCount(0)
    if (!phone(page)) {
      await undelivered(page, 'tgt-releases').hover()
      await expect(
        page.getByRole('tooltip').filter({ hasText: '3 messages in the last 7 days were not delivered.' }),
      ).toBeVisible()
    }
  })

  test('Send again is the first item of the menu, on only for a target that is on and has messages to send', async ({
    page,
  }) => {
    const api = await mockAlerts(page, { targets: WITH_UNDELIVERED })
    await go(page)
    await menu(page, 'tgt-releases').click()
    await expect(page.getByRole('menuitem').first()).toHaveText('Send again')
    await expect(sendAgain(page)).not.toHaveAttribute('aria-disabled', 'true')
    await page.keyboard.press('Escape')

    // Nothing to send: off, and nothing said about it.
    await menu(page, 'tgt-pager').click()
    await expect(sendAgain(page)).toHaveAttribute('aria-disabled', 'true')
    await sendAgain(page).click({ force: true })
    await page.keyboard.press('Escape')

    // Off: disabled, with the hint.
    await menu(page, 'tgt-ops').click()
    await expect(sendAgain(page)).toHaveAttribute('aria-disabled', 'true')
    if (!phone(page)) {
      await sendAgain(page).hover()
      await expect(page.getByRole('tooltip').filter({ hasText: 'Switch the target on first' })).toBeVisible()
    }
    await sendAgain(page).click({ force: true })
    await expect(sendAgain(page)).toBeVisible()
    expect(written(api)).toEqual([])
  })

  test('Send again queues the messages with no question first, says how many, and the count goes', async ({ page }) => {
    const api = await mockAlerts(page, { targets: WITH_UNDELIVERED })
    await go(page)
    await menu(page, 'tgt-releases').click()
    await sendAgain(page).click()
    // No dialog: it only queues copies.
    await expect(layer(page)).toHaveCount(0)
    await expect(toast(page, '3 messages queued for #releases. They go out within 15 minutes.')).toBeVisible()
    expect(written(api)).toEqual([{ method: 'POST', path: '/v1/dash/alert-targets/tgt-releases/resend', body: null }])
    // The list is read again, so the count is what is left.
    await expect(undelivered(page, 'tgt-releases')).toHaveCount(0)
    await expect(menu(page, 'tgt-releases')).toBeFocused()

    await menu(page, 'tgt-oncall').click()
    await sendAgain(page).click()
    await expect(toast(page, '1 message queued for On-call. It goes out within 15 minutes.')).toBeVisible()
    await expect(undelivered(page, 'tgt-oncall')).toHaveCount(0)
    // The error stays: Send again doesn't clear what the target last said.
    await expect(row(page, 'tgt-oncall').locator('[data-slot="last-delivery"]')).toBeVisible()
  })

  test('Send again says so when nothing was left to send, and the list catches up', async ({ page }) => {
    const api = await mockAlerts(page, { targets: WITH_UNDELIVERED })
    await go(page)
    // Another owner already sent them again: the server has none, the page doesn't know yet.
    api.targets.find((t) => t.id === 'tgt-releases')!.undelivered = 0
    await menu(page, 'tgt-releases').click()
    await sendAgain(page).click()
    await expect(toast(page, 'Nothing to send again for #releases.')).toBeVisible()
    await expect(undelivered(page, 'tgt-releases')).toHaveCount(0)
  })

  test('a Send again the server refuses shows the API’s message in an error toast', async ({ page }) => {
    const api = await mockAlerts(page, { targets: WITH_UNDELIVERED })
    await go(page)
    api.fail.resend = 500
    await menu(page, 'tgt-releases').click()
    await sendAgain(page).click()
    await expect(toast(page, 'Couldn’t queue the messages. The database is busy.')).toBeVisible()
    await expect(undelivered(page, 'tgt-releases')).toContainText('3 not delivered')
  })

  test('a second Send again while the first is on its way sends nothing more', async ({ page }) => {
    const api = await mockAlerts(page, { targets: WITH_UNDELIVERED })
    await go(page)
    const release = api.hold('resend')
    await menu(page, 'tgt-releases').click()
    await sendAgain(page).click()
    await expect(page.getByRole('menu')).toHaveCount(0)
    await menu(page, 'tgt-releases').click()
    await sendAgain(page).click()
    release()
    await expect(toast(page, '3 messages queued for #releases. They go out within 15 minutes.')).toBeVisible()
    expect(written(api)).toHaveLength(1)
  })

  test('a target that is switched on again can send again', async ({ page }) => {
    const api = await mockAlerts(page, { targets: WITH_UNDELIVERED })
    await go(page)
    await toggle(page, 'tgt-ops').click()
    await expect(toggle(page, 'tgt-ops')).toBeChecked()
    await menu(page, 'tgt-ops').click()
    await expect(sendAgain(page)).not.toHaveAttribute('aria-disabled', 'true')
    await sendAgain(page).click()
    await expect(toast(page, '2 messages queued for Ops Discord. They go out within 15 minutes.')).toBeVisible()
    expect(written(api).map((call) => call.path)).toEqual([
      '/v1/dash/alert-targets/tgt-ops',
      '/v1/dash/alert-targets/tgt-ops/resend',
    ])
  })

  test('Delete target takes the row away at once, and Undo brings it back without a request', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    await menu(page, 'tgt-pager').click()
    await page.getByRole('menuitem', { name: 'Delete target' }).click()
    await expect(row(page, 'tgt-pager')).toHaveCount(0)
    await expect(toast(page, 'Target deleted.')).toBeVisible()
    expect(written(api)).toHaveLength(0)
    await toast(page, 'Target deleted.').getByRole('button', { name: 'Undo' }).click()
    await expect(row(page, 'tgt-pager')).toBeVisible()
    // Past the toast's life, nothing was sent.
    await page.waitForTimeout(500)
    expect(written(api)).toHaveLength(0)
  })

  test('the delete is sent when the toast closes', async ({ page }) => {
    test.setTimeout(45_000)
    const api = await mockAlerts(page)
    await go(page)
    await menu(page, 'tgt-pager').click()
    await page.getByRole('menuitem', { name: 'Delete target' }).click()
    await expect(row(page, 'tgt-pager')).toHaveCount(0)
    expect(written(api)).toHaveLength(0)
    // A toast stays while it is hovered, and the menu's last click can leave the pointer over it.
    await page.mouse.move(2, 2)
    await expect.poll(() => written(api).length, { timeout: 15_000 }).toBe(1)
    expect(written(api)[0]).toEqual({ method: 'DELETE', path: '/v1/dash/alert-targets/tgt-pager', body: null })
    await expect(row(page, 'tgt-pager')).toHaveCount(0)
    await expect(row(page, 'tgt-releases')).toBeVisible()
  })

  test('the delete is sent when the member leaves the page', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    await menu(page, 'tgt-pager').click()
    await page.getByRole('menuitem', { name: 'Delete target' }).click()
    expect(written(api)).toHaveLength(0)
    // To another section, inside the page: a link on a desktop, the section select on a phone.
    const link = page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Deployment' })
    if (await link.isVisible()) await link.click()
    else await page.locator('select:visible').first().selectOption('deployment')
    await expect(page).toHaveURL(`${ORIGIN}/settings/deployment`)
    await expect.poll(() => written(api).length).toBe(1)
    expect(written(api)[0]).toEqual({ method: 'DELETE', path: '/v1/dash/alert-targets/tgt-pager', body: null })
  })

  test('a second delete sends the first, and a failed one brings its row back with an error', async ({ page }) => {
    const api = await mockAlerts(page)
    api.fail.delete = 503
    await go(page)
    await menu(page, 'tgt-pager').click()
    await page.getByRole('menuitem', { name: 'Delete target' }).click()
    expect(written(api)).toHaveLength(0)
    await menu(page, 'tgt-ops').click()
    await page.getByRole('menuitem', { name: 'Delete target' }).click()
    // The first went out when the second took its place, and was refused.
    await expect.poll(() => written(api).length).toBe(1)
    await expect(toast(page, 'Couldn’t delete Pager hook. The database is busy.')).toBeVisible()
    await expect(row(page, 'tgt-pager')).toBeVisible()
    await expect(row(page, 'tgt-ops')).toHaveCount(0)
  })

  test('deleting the last target shows the empty state, and Undo brings the row back', async ({ page }) => {
    await mockAlerts(page, { targets: [TARGETS[0]!] })
    await go(page)
    await menu(page, 'tgt-releases').click()
    await page.getByRole('menuitem', { name: 'Delete target' }).click()
    await expect(page.getByRole('heading', { name: 'No targets yet' })).toBeVisible()
    await toast(page, 'Target deleted.').getByRole('button', { name: 'Undo' }).click()
    await expect(row(page, 'tgt-releases')).toBeVisible()
  })

  test('with no targets, it says alerts only show in the inbox and offers Add target…', async ({ page }) => {
    await mockAlerts(page, { targets: [] })
    await go(page)
    await expect(page.getByRole('heading', { name: 'No targets yet' })).toBeVisible()
    await expect(page.getByText('Until you add one, alerts only show in the inbox.')).toBeVisible()
    await expect(page.locator('[data-action="add-target-empty"]')).toHaveText('Add target…')
    await expect(page.getByText('Reminders show in the inbox only.')).toHaveCount(0)
    // Adding the first target from the empty state puts focus back on the page’s own button once the empty state is gone.
    await page.locator('[data-action="add-target-empty"]').click()
    await layer(page).getByLabel('Name').fill('#deploys')
    await layer(page).getByLabel('Webhook URL').fill('https://hooks.example.com/x')
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)
    await expect(page.locator('[data-action="add-target-empty"]')).toHaveCount(0)
    await expect(headerAdd(page)).toBeFocused()
  })

  test('a list that fails says so and tries again', async ({ page }) => {
    await mockAlerts(page)
    // The console asks again on its own: this one keeps failing until it is lifted.
    const down = /\/v1\/dash\/alert-targets$/
    await page.route(down, (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: '{"error":"internal","message":"the database is busy"}',
      }),
    )
    await go(page)
    await expect(page.getByRole('heading', { name: 'Couldn’t load alert targets.' })).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.getByText('the database is busy')).toBeVisible()
    await page.unroute(down)
    await page.getByRole('button', { name: 'Try again' }).click()
    await expect(row(page, 'tgt-releases')).toBeVisible()
  })

  test('offline, Add target…, the switches, Send test and the menu are off', async ({ page, context }) => {
    await mockAlerts(page)
    await go(page)
    await context.setOffline(true)
    await expect(page.getByRole('status').filter({ hasText: 'You’re offline' })).toBeVisible()
    await expect(headerAdd(page)).toHaveAttribute('aria-disabled', 'true')
    await expect(toggle(page, 'tgt-releases')).toHaveAttribute('aria-disabled', 'true')
    await expect(sendTest(page, 'tgt-releases')).toHaveAttribute('aria-disabled', 'true')
    await menu(page, 'tgt-releases').click()
    await expect(sendAgain(page)).toHaveAttribute('aria-disabled', 'true')
    await expect(page.getByRole('menuitem', { name: 'Change what it sends…' })).toHaveAttribute('aria-disabled', 'true')
    await expect(page.getByRole('menuitem', { name: 'Delete target' })).toHaveAttribute('aria-disabled', 'true')
    await context.setOffline(false)
  })

  test('at this width it is a table or cards, with the same controls', async ({ page }) => {
    await mockAlerts(page)
    await go(page)
    const table = page.getByRole('table')
    if (phone(page)) {
      // Each row is a card: name and switch, then kind and what it sends, then Send test and the menu.
      await expect(table).toBeHidden()
      const card = row(page, 'tgt-oncall')
      await expect(card).toBeVisible()
      await expect(card).toContainText('Email · Alerts and reports')
      await expect(card.locator('[data-slot="last-delivery"]')).toContainText('Failing. Last error 10:42: http_500')
      await expect(card.locator('[data-target-switch]')).toBeVisible()
      await expect(card.locator('[data-target-test]')).toBeVisible()
      await expect(card.locator('[data-target-actions]')).toBeVisible()
      const box = async (locator: Locator) => (await locator.boundingBox())!
      expect((await box(card.locator('[data-target-switch]'))).y).toBeLessThan(
        (await box(card.locator('[data-target-test]'))).y,
      )
    } else {
      await expect(table).toBeVisible()
      for (const name of ['On', 'Target', 'Kind', 'Sends', 'Last delivery']) {
        await expect(table.getByRole('columnheader', { name, exact: true })).toBeVisible()
      }
    }
  })

  test('the Email sender form: Save waits for a change, an empty address turns email off', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page)
    const form = page.locator('[data-slot="email-sender"]')
    const save = form.locator('[data-action="save-email-sender"]')
    await expect(form.getByRole('heading', { name: 'Email', exact: true })).toBeVisible()
    await expect(form.getByText('Verified in Resend. Leave empty to turn email off.')).toBeVisible()
    await expect(form.getByLabel('From address')).toHaveValue('')
    await expect(save).toHaveAttribute('aria-disabled', 'true')

    // A field is checked when focus leaves it.
    await form.getByLabel('From address').fill('not an address')
    await form.getByLabel('From address').blur()
    await expect(form.getByText('Enter an email address, like alerts@example.com.')).toBeVisible()
    await expect(form.getByLabel('From address')).toHaveAccessibleDescription(/Enter an email address/)
    await save.click({ force: true })
    expect(written(api)).toHaveLength(0)

    await form.getByLabel('From address').fill('Torq <alerts@example.com>')
    await expect(form.getByText('Enter an email address, like alerts@example.com.')).toHaveCount(0)
    await save.click()
    await expect(toast(page, 'Email sender saved.')).toBeVisible()
    expect(written(api)).toEqual([
      { method: 'PATCH', path: '/v1/dash/settings', body: { emailFrom: 'Torq <alerts@example.com>' } },
    ])
    // Saved: the button waits for the next change.
    await expect(save).toHaveAttribute('aria-disabled', 'true')

    // Empty turns email off.
    await form.getByLabel('From address').fill('')
    await save.click()
    await expect.poll(() => written(api).length).toBe(2)
    expect(written(api)[1]!.body).toEqual({ emailFrom: null })
    await expect(form.getByLabel('From address')).toHaveValue('')
    await expect(save).toHaveAttribute('aria-disabled', 'true')
  })

  test('the Email sender form starts from what is saved, and a failed save says why', async ({ page }) => {
    const api = await mockAlerts(page, { settings: { emailFrom: 'alerts@example.com' } })
    await go(page)
    const form = page.locator('[data-slot="email-sender"]')
    await expect(form.getByLabel('From address')).toHaveValue('alerts@example.com')
    await form.getByLabel('From address').fill('ops@example.com')
    api.fail.save = 503
    await form.locator('[data-action="save-email-sender"]').click()
    await expect(form.getByRole('alert')).toContainText('Couldn’t save the email sender. The database is busy.')
    await expect(form.getByLabel('From address')).toHaveValue('ops@example.com')
    await form.locator('[data-action="save-email-sender"]').click()
    await expect(toast(page, 'Email sender saved.')).toBeVisible()
  })

  test('someone who isn’t an owner has no Alerts, and its address shows the 403 panel', async ({ page }) => {
    const api = await mockAlerts(page)
    await go(page, 'viewer')
    await expect(page.getByText('Your role can’t open this.')).toBeVisible()
    await expect(page.getByText('Owners can.')).toBeVisible()
    await expect(page.locator('[data-action="add-target"]')).toHaveCount(0)
    if (!phone(page)) {
      const list = page.getByRole('navigation', { name: 'Settings sections' })
      await expect(list.getByRole('link', { name: 'Passkeys' })).toBeVisible()
      await expect(list.getByRole('link', { name: 'Alerts' })).toHaveCount(0)
    }
    // The panel asked for nothing.
    expect(api.calls).toHaveLength(0)
  })

  test('an owner’s Settings lists Alerts between Members and Checks', async ({ page }) => {
    test.skip(phone(page), 'the list is a select under 640 px')
    await mockAlerts(page)
    await go(page)
    const names = await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link').allTextContents()
    expect(names.slice(0, 4)).toEqual(['Projects', 'Members', 'Alerts', 'Checks'])
  })

  test('the old address, /settings/notifications, lands on /settings/alerts', async ({ page }) => {
    await mockAlerts(page)
    await fixClock(page.context())
    await signIn(page.context(), 'owner')
    await page.goto(`${ORIGIN}/settings/notifications`)
    await page.waitForSelector('h1', { timeout: 15_000 })
    await expect(page).toHaveURL(`${ORIGIN}/settings/alerts`)
    await expect(page.getByRole('heading', { name: 'Alerts', exact: true })).toBeVisible()
  })
})

test.describe('against the real server', () => {
  // What the tests changed: the targets, and the email sender. The audit rows after the fixture's own go with resetDb.
  const undo = () =>
    resetDb(`DELETE FROM outbox; DELETE FROM alert_targets; DELETE FROM settings WHERE key = 'email_from';`)
  test.beforeEach(undo)
  test.afterAll(undo)

  const headers = { 'x-torq': '1', 'x-torq-now': NOW, origin: ORIGIN, 'content-type': 'application/json' }

  test('an owner adds a target, switches it off, changes what it sends, and the audit log has each change', async ({
    page,
  }) => {
    await go(page)
    await expect(page.getByRole('heading', { name: 'No targets yet' })).toBeVisible()
    await headerAdd(page).click()
    await layer(page).getByLabel('Name').fill('#releases')
    await layer(page).getByLabel('Webhook URL').fill('https://hooks.slack.com/services/T000/B000/FAKE0fake1')
    await confirm(page).click()
    await expect(toast(page, 'Target added.')).toBeVisible()
    const added = page.locator('[data-target]:visible').first()
    await expect(added).toContainText('#releases')
    await expect(added).toContainText('Slack')

    // The server keeps the link, and gives it back to no one.
    const list = await (await page.request.get(`${ORIGIN}/v1/dash/alert-targets`, { headers })).text()
    expect(list).toContain('#releases')
    expect(list).not.toContain('FAKE0fake1')

    await added.locator('[data-target-switch]').click()
    await expect(added.locator('[data-target-switch]')).not.toBeChecked()
    await added.locator('[data-target-actions]').click()
    await page.getByRole('menuitem', { name: 'Change what it sends…' }).click()
    await layer(page).getByRole('checkbox', { name: 'Feedback reports' }).click()
    await confirm(page).click()
    await expect(toast(page, 'Target updated.')).toBeVisible()
    await expect(added).toContainText('Alerts and reports')

    // After a reload, the server's own state: off, and sending both.
    await page.reload()
    await settle(page)
    const again = page.locator('[data-target]:visible').first()
    await expect(again.locator('[data-target-switch]')).not.toBeChecked()
    await expect(again).toContainText('Alerts and reports')

    await page.goto(`${ORIGIN}/settings/audit`)
    await settle(page)
    for (const sentence of [
      'Added the target #releases',
      'Turned off the target #releases',
      'Changed what #releases sends',
    ]) {
      await expect(page.getByText(sentence).locator('visible=true').first()).toBeVisible()
    }
  })

  test('Send again queues a new row for a message Torq gave up on, and the audit log says so', async ({ page }) => {
    const at = (ms: number) => new Date(Date.parse(NOW) - ms).toISOString()
    sql(`
      INSERT INTO alert_targets (id, kind, name, url, severities, created_by)
        VALUES ('tgt-again', 'slack', '#releases', 'https://hooks.example/again', 'alert', 'user:test');
      INSERT INTO outbox (item_id, target_id, attempts, next_at, sent_at, error)
        SELECT id, 'tgt-again', 5, '${at(3_600_000)}', '${at(1_800_000)}', 'answered 500' FROM items WHERE severity = 'alert' LIMIT 1;`)
    await go(page)
    const card = page.locator('[data-target="tgt-again"]:visible')
    await expect(card.locator('[data-slot="undelivered"]')).toContainText('1 not delivered')
    await card.locator('[data-target-actions]').click()
    await sendAgain(page).click()
    await expect(toast(page, '1 message queued for #releases. It goes out within 15 minutes.')).toBeVisible()
    await expect(card.locator('[data-slot="undelivered"]')).toHaveCount(0)

    await page.goto(`${ORIGIN}/settings/audit`)
    await settle(page)
    await expect(page.getByText('Sent 1 message to #releases again').locator('visible=true').first()).toBeVisible()
  })

  test('the server refuses a link that isn’t public, and the dialog shows its words', async ({ page }) => {
    await go(page)
    await headerAdd(page).click()
    await layer(page).getByLabel('Name').fill('Local')
    // It starts with https://, so the form lets it go; the server knows a private name when it sees one.
    await layer(page).getByLabel('Webhook URL').fill('https://localhost/hook')
    await confirm(page).click()
    await expect(layer(page).getByRole('alert')).toContainText('Url must be an https: link to a public host.')
  })

  test('a webhook’s secret comes from the server once, and the list never has it', async ({ page }) => {
    await go(page)
    await headerAdd(page).click()
    await layer(page).getByRole('radio', { name: 'Webhook' }).click()
    await layer(page).getByLabel('Name').fill('CI hook')
    await layer(page).getByLabel('Webhook URL').fill('https://ci.example.com/hooks/FAKE0fake1')
    await confirm(page).click()
    await expect(layer(page).getByRole('heading', { name: 'Target added' })).toBeVisible()
    const secret = await layer(page).getByLabel('Secret').inputValue()
    expect(secret).toMatch(/^whsec_[\w-]{30,}$/)
    await finish(page)
    const list = await (await page.request.get(`${ORIGIN}/v1/dash/alert-targets`, { headers })).text()
    expect(list).toContain('CI hook')
    expect(list).not.toContain(secret)
    expect(list).not.toContain('FAKE0fake1')
  })

  test('the email sender is kept by the server, and an empty one turns email off', async ({ page }) => {
    await go(page)
    const form = page.locator('[data-slot="email-sender"]')
    await form.getByLabel('From address').fill('Torq <alerts@example.com>')
    await form.locator('[data-action="save-email-sender"]').click()
    await expect(toast(page, 'Email sender saved.')).toBeVisible()
    await page.reload()
    await settle(page)
    await expect(form.getByLabel('From address')).toHaveValue('Torq <alerts@example.com>')
    await form.getByLabel('From address').fill('')
    const saved = page.waitForResponse((r) => r.url().endsWith('/v1/dash/settings') && r.request().method() === 'PATCH')
    await form.locator('[data-action="save-email-sender"]').click()
    expect((await saved).status()).toBe(200)
    await page.reload()
    await settle(page)
    await expect(form.getByLabel('From address')).toHaveValue('')
  })

  test('a delete waits for the Undo toast, and then the server has no such target', async ({ page }) => {
    await go(page)
    await headerAdd(page).click()
    await layer(page).getByLabel('Name').fill('#releases')
    await layer(page).getByLabel('Webhook URL').fill('https://hooks.slack.com/services/T000/B000/x')
    await confirm(page).click()
    await expect(toast(page, 'Target added.')).toBeVisible()
    const added = page.locator('[data-target]:visible').first()
    await added.locator('[data-target-actions]').click()
    await page.getByRole('menuitem', { name: 'Delete target' }).click()
    await expect(page.getByRole('heading', { name: 'No targets yet' })).toBeVisible()
    // Leaving the page sends it.
    const link = page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Deployment' })
    if (await link.isVisible()) await link.click()
    else await page.locator('select:visible').first().selectOption('deployment')
    await expect(page).toHaveURL(`${ORIGIN}/settings/deployment`)
    await expect
      .poll(async () => (await (await page.request.get(`${ORIGIN}/v1/dash/alert-targets`, { headers })).json()).targets)
      .toEqual([])
  })

  test('a viewer gets the 403 panel, and the server refuses its requests', async ({ page }) => {
    await go(page, 'viewer')
    await expect(page.getByText('Your role can’t open this.')).toBeVisible()
    // The page's own session is the viewer's.
    const refused = await page.request.get(`${ORIGIN}/v1/dash/alert-targets`, { headers })
    expect(refused.status()).toBe(403)
  })
})
