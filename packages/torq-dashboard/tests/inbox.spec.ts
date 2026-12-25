/**
 * The inbox (docs/designs/dashboard.md, Screens → Inbox; Shell and navigation → Keyboard) and Settings → Checks. They
 * write to the fixture's database, so each test starts from `resetDb()`.
 */
import { expect, test, type Page } from '@playwright/test'
import { resetDb } from './fixtures/reset'
import { IDS, NOW, ORIGIN, fixClock, layer, openItemMenu, settle, signIn } from './screens'

const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1280) < 640

async function go(page: Page, path: string, role: 'owner' | 'viewer' = 'owner'): Promise<void> {
  await fixClock(page.context())
  await signIn(page.context(), role)
  await page.goto(`${ORIGIN}${path}`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
}

const headers = { 'x-torq': '1', 'x-torq-now': NOW, origin: ORIGIN, 'content-type': 'application/json' }
const toastText = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text })
const detail = (page: Page) => page.locator('[data-slot="item-detail"]')
const stateOf = (page: Page) => detail(page).getByText(/^(Open|Acknowledged|Resolved)$/)
const rows = (page: Page) => page.locator('[data-slot="item-row"]')
const row = (page: Page, key: string) => page.locator(`[data-slot="item-row"][data-key="${key}"]`)

/** What the server holds for an item. */
async function stored(page: Page, appId: string, number: number) {
  const response = await page.request.get(`${ORIGIN}/v1/dash/items/${encodeURIComponent(appId)}/${number}`, { headers })
  return (await response.json()) as { item: { state: string; assignee: string | null }; tags: string[] }
}

test.beforeEach(() => resetDb())
test.afterAll(() => resetDb())

test.describe('the list', () => {
  test('Open shows every unresolved item, newest first, with the count in the top bar and the title', async ({
    page,
  }) => {
    await go(page, '/inbox')
    await expect(rows(page)).toHaveCount(7)
    const keys = await rows(page).evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.key))
    expect(keys).toEqual(['my-app/12', 'other-app/2', 'my-app/9', 'my-app/13', 'my-app/11', 'my-app/10', '*/1'])
    // The count is critical-tinted while an alert is open, and the title leads with it.
    const count = page.locator('[data-slot="top-bar"] [data-slot="count"]').first()
    await expect(count).toHaveText('7')
    await expect(page).toHaveTitle('(7) Inbox · Torq')
    // The deployment's own item says so.
    await expect(row(page, '*/1')).toContainText('Deployment')
  })

  test('a row shows up to two of its tags from the list, before the item is opened', async ({ page }) => {
    await go(page, '/inbox')
    await expect(row(page, 'my-app/11')).toContainText('android')
    await expect(row(page, 'my-app/10')).toContainText('staging')
    await expect(row(page, 'my-app/10')).toContainText('cdn')
    await expect(row(page, 'my-app/12')).not.toContainText('android')
  })

  test('each filter narrows the same list', async ({ page }) => {
    await go(page, '/inbox')
    const filter = (name: string) => page.getByRole('radio', { name, exact: true })
    for (const [name, count] of [
      ['Mine', 1],
      ['Alerts', 4],
      ['Reports', 2],
      ['Reminders', 1],
      ['Open', 7],
    ] as const) {
      await filter(name).click()
      await expect(rows(page)).toHaveCount(count)
    }
    // The filter is in the address.
    await filter('Alerts').click()
    await expect(page).toHaveURL(/\?filter=alerts/)
  })

  test('a filter with nothing in it says so, and Clear filters goes back to Open', async ({ page }) => {
    await go(page, '/inbox?filter=mine&appId=other-app')
    await expect(page.getByRole('heading', { name: 'No items match' })).toBeVisible()
    await page.getByRole('button', { name: 'Clear filters' }).click()
    await expect(rows(page)).toHaveCount(7)
    await expect(page).not.toHaveURL(/filter=|appId=/)
  })

  test('the project switcher filters the inbox in place', async ({ page }) => {
    await go(page, '/inbox')
    await page.getByRole('button', { name: /All projects, switch project/ }).click()
    await page.getByRole('menuitemradio', { name: /Other App/ }).click()
    await expect(page).toHaveURL(/\/inbox\?appId=other-app/)
    await expect(rows(page)).toHaveCount(1)
    await expect(row(page, 'other-app/2')).toBeVisible()
  })

  test('the first row is selected on load (from 1,024 px) and the pane shows it', async ({ page }) => {
    test.skip(isPhone(page))
    await go(page, '/inbox')
    await expect(row(page, 'my-app/12')).toHaveAttribute('aria-current', 'true')
    await expect(detail(page)).toContainText('Failure rate is above 5%')
  })

  test('the split view appears at 1,024 px and not under it', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 })
    await go(page, '/inbox')
    await expect(page.locator('[data-slot="inbox-split"]')).toBeVisible()
    await expect(detail(page)).toBeVisible()
    // Under 1,024 px the list and the item are two routes.
    await page.setViewportSize({ width: 1023, height: 800 })
    await expect(page.locator('[data-slot="inbox-split"]')).toHaveCount(0)
    await expect(detail(page)).toHaveCount(0)
    await row(page, 'my-app/12').click()
    await expect(page).toHaveURL(/\/inbox\/my-app\/12/)
    await expect(detail(page)).toBeVisible()
    await expect(rows(page)).toHaveCount(0)
    await page
      .getByRole('link', { name: /Inbox$/ })
      .first()
      .click()
    await expect(rows(page)).toHaveCount(7)
  })

  test('the inbox refetches every 5 minutes, and only while the page is visible', async ({ page, context }) => {
    await context.setExtraHTTPHeaders({ 'x-torq-now': NOW })
    await signIn(context, 'owner')
    await page.clock.install({ time: new Date(NOW) })
    const hits: string[] = []
    page.on('request', (request) => {
      if (/\/v1\/dash\/items\?/.test(request.url())) hits.push(request.url())
    })
    await page.goto(`${ORIGIN}/inbox`)
    await page.waitForSelector('h1', { timeout: 15_000 })
    await expect(rows(page).first()).toBeVisible()
    // One list per unresolved state and severity: open and acknowledged, each for alert, reminder and report.
    const LISTS = 6
    const first = hits.length
    expect(first).toBe(LISTS)

    // Visible: the next fetch is 5 minutes on, not before.
    await page.clock.runFor(4 * 60_000)
    await page.waitForTimeout(400)
    expect(hits.length).toBe(first)
    await page.clock.runFor(60_000 + 100)
    await expect.poll(() => hits.length).toBe(first + LISTS)

    // Hidden: the interval ticks and fetches nothing.
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true })
      Object.defineProperty(document, 'hidden', { get: () => true, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.clock.runFor(5 * 60_000 + 100)
    await page.waitForTimeout(500)
    expect(hits.length).toBe(first + LISTS)
  })
})

test.describe('changes', () => {
  test('a forced 500 reverts Acknowledge at once and shows an error toast', async ({ page }) => {
    await go(page, '/inbox/my-app/12')
    let answer = () => {}
    const held = new Promise<void>((done) => (answer = done))
    await page.route('**/v1/dash/items/my-app/12', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      await held
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'internal', message: 'The database is busy.' }),
      })
    })
    await expect(stateOf(page)).toHaveText('Open')
    await detail(page).locator('[data-item-action="acknowledge"]').click()
    // At once, before the server has answered.
    await expect(stateOf(page)).toHaveText('Acknowledged')
    answer()
    await expect(toastText(page, 'Couldn’t acknowledge #12. The database is busy.')).toBeVisible()
    await expect(stateOf(page)).toHaveText('Open')
    expect((await stored(page, 'my-app', 12)).item.state).toBe('open')
  })

  test('a forced 500 puts a resolved item back and takes its Undo toast away', async ({ page }) => {
    test.skip(isPhone(page))
    await go(page, '/inbox/my-app/12')
    await page.route('**/v1/dash/items/my-app/12', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'internal', message: 'The database is busy.' }),
      })
    })
    await detail(page).locator('[data-item-action="resolve"]').click()
    await expect(toastText(page, 'Couldn’t resolve #12. The database is busy.')).toBeVisible()
    await expect(row(page, 'my-app/12')).toHaveAttribute('data-state', 'open')
    await expect(toastText(page, 'Resolved #12.')).toHaveCount(0)
  })

  test('Undo reopens a resolved item and the audit log says it was reopened', async ({ page }) => {
    await go(page, '/inbox/my-app/12')
    await detail(page).locator('[data-item-action="resolve"]').click()
    const toast = toastText(page, 'Resolved #12.')
    await expect(toast).toBeVisible()
    await expect.poll(async () => (await stored(page, 'my-app', 12)).item.state).toBe('resolved')
    if (!isPhone(page)) await expect(row(page, 'my-app/12')).toHaveCount(0)
    await toast.getByRole('button', { name: 'Undo' }).click()
    await expect.poll(async () => (await stored(page, 'my-app', 12)).item.state).toBe('open')
    if (!isPhone(page)) await expect(row(page, 'my-app/12')).toHaveAttribute('data-state', 'open')
    const audit = await page.request.get(`${ORIGIN}/v1/dash/audit?target=${IDS.NEW}&limit=5`, { headers })
    const entries = ((await audit.json()) as { entries: { action: string; detail: Record<string, unknown> }[] }).entries
    expect(entries.map((e) => e.action).slice(0, 2)).toEqual(['item.opened', 'item.resolved'])
    expect(entries[0]?.detail.reopened).toBe(true)
  })

  test('Assign and Tag apply at once, and are saved', async ({ page }) => {
    await go(page, '/inbox/my-app/12')
    await openItemMenu(page, 'Assign…')
    await layer(page).getByLabel('Assign to').selectOption({ label: 'Sam Rivera (you)' })
    await layer(page).getByRole('button', { name: 'Assign', exact: true }).click()
    await expect(detail(page)).toContainText('Assigned to Sam Rivera')
    await expect.poll(async () => (await stored(page, 'my-app', 12)).item.assignee).toBe('u-sam')

    await openItemMenu(page, 'Tag…')
    await layer(page).getByRole('textbox', { name: 'Tags' }).fill('Billing,')
    await layer(page).getByRole('textbox', { name: 'Tags' }).fill('ios')
    await layer(page).getByRole('button', { name: 'Save tags' }).click()
    await expect.poll(async () => (await stored(page, 'my-app', 12)).tags).toEqual(['billing', 'ios'])
    // The list row shows them at once.
    if (!isPhone(page)) await expect(row(page, 'my-app/12')).toContainText('billing')
  })

  test('a viewer sees the actions off, with the reason, and nothing is sent', async ({ page }) => {
    await go(page, '/inbox/my-app/12', 'viewer')
    const button = detail(page).locator('[data-item-action="acknowledge"]')
    await expect(button).toHaveAttribute('aria-disabled', 'true')
    const posts: string[] = []
    page.on('request', (request) => request.method() === 'POST' && posts.push(request.url()))
    await button.click({ force: true })
    await page.waitForTimeout(300)
    expect(posts).toEqual([])
    await expect(stateOf(page)).toHaveText('Open')
  })

  test('an item that is gone says so', async ({ page }) => {
    await go(page, '/inbox/my-app/999')
    await expect(page.getByRole('heading', { name: 'No such item' })).toBeVisible()
  })
})

test.describe('an alert’s release actions', () => {
  test('two taps pause a rollout at 375 px, and the rate and the button are in view', async ({ page }) => {
    test.skip(!isPhone(page))
    await go(page, '/inbox/my-app/12')
    const button = page.locator('[data-action="pause"]:visible').first()
    await expect(button).toHaveText('Pause rollout…')
    const height = page.viewportSize()!.height
    const rate = page.locator('[data-slot="release-block"] .t-stat')
    await expect(rate).toHaveText('6.1%')
    expect((await rate.boundingBox())!.y + (await rate.boundingBox())!.height).toBeLessThan(height)
    expect((await button.boundingBox())!.y + (await button.boundingBox())!.height).toBeLessThanOrEqual(height)
    let taps = 0
    await button.click()
    taps += 1
    await layer(page).locator('[data-slot="confirm"]').click()
    taps += 1
    await expect(toastText(page, 'Paused at 10%.')).toBeVisible()
    expect(taps).toBe(2)
  })

  test('the alert’s release block names the rate, the threshold and the release, with Pause first', async ({
    page,
  }) => {
    test.skip(isPhone(page))
    await go(page, '/inbox/my-app/12')
    const block = page.locator('[data-slot="release-block"]')
    await expect(block).toContainText('Failure rate 6.1% (4.3–8.5)')
    await expect(block).toContainText('Threshold 5%')
    await expect(block.getByRole('link', { name: '01JG8Q2M…' })).toBeVisible()
    await expect(block.locator('[data-action="pause"]')).toBeVisible()
  })

  test('?confirm=pause opens the Pause confirmation and changes nothing until it is confirmed', async ({ page }) => {
    const patches: string[] = []
    page.on('request', (request) => request.method() === 'PATCH' && patches.push(request.url()))
    await go(page, '/inbox/my-app/12?confirm=pause')
    await expect(layer(page).getByRole('heading', { name: 'Pause rollout at 10%?' })).toBeVisible()
    await page.waitForTimeout(300)
    expect(patches).toEqual([])
    await expect(page).not.toHaveURL(/confirm=/)
    await layer(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(layer(page)).toHaveCount(0)
    const response = await page.request.get(`${ORIGIN}/v1/dash/releases/${IDS.NEW}?days=7`, { headers })
    expect(((await response.json()) as { release: { paused: boolean } }).release.paused).toBe(false)
    expect(patches).toEqual([])
  })
})

test.describe('the keys', () => {
  test.skip(({ page }) => isPhone(page), 'touch has no keyboard')

  test('j and k move through the list, a acknowledges, r resolves', async ({ page }) => {
    await go(page, '/inbox')
    await row(page, 'my-app/12').focus()
    await page.keyboard.press('j')
    await expect(row(page, 'other-app/2')).toBeFocused()
    await page.keyboard.press('k')
    await expect(row(page, 'my-app/12')).toBeFocused()
    await page.keyboard.press('a')
    await expect(row(page, 'my-app/12')).toHaveAttribute('data-state', 'acknowledged')
    await expect.poll(async () => (await stored(page, 'my-app', 12)).item.state).toBe('acknowledged')
    await page.keyboard.press('r')
    await expect(row(page, 'my-app/12')).toHaveCount(0)
    await expect(toastText(page, 'Resolved #12.')).toBeVisible()
    // Focus went to the row that took its place.
    await expect(row(page, 'other-app/2')).toBeFocused()
  })

  test('the list keys work only while the list has focus', async ({ page }) => {
    await go(page, '/inbox')
    await page.locator('#page-title').focus()
    await page.keyboard.press('r')
    await page.waitForTimeout(300)
    await expect(rows(page)).toHaveCount(7)
  })

  test('shortcuts don’t fire in a text field, and g then i goes to the inbox', async ({ page }) => {
    await go(page, '/settings/checks')
    const field = page.getByLabel('Threshold')
    await field.focus()
    await page.keyboard.press('?')
    await expect(layer(page)).toHaveCount(0)
    await page.keyboard.press('g')
    await page.keyboard.press('i')
    await expect(page).toHaveURL(/\/settings\/checks/)
    await page.evaluate(() => (document.activeElement as HTMLElement).blur())
    // Both keys at once: the second counts only within a second of the first.
    const chord = (keys: string) =>
      page.evaluate((all) => {
        for (const key of all) document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      }, keys)
    await chord('gi')
    await expect(page).toHaveURL(/\/inbox$/)
    await expect(rows(page)).toHaveCount(7)
    await chord('gp')
    await expect(page).toHaveURL(/\/$/)
  })

  test('? opens the overlay, and “Single-key shortcuts” off turns ? and the rest off', async ({ page }) => {
    await go(page, '/settings/checks')
    await page.keyboard.press('?')
    const overlay = layer(page)
    await expect(overlay.getByRole('heading', { name: 'Keyboard shortcuts' })).toBeVisible()
    await expect(overlay).toContainText('Anywhere')
    await expect(overlay).toContainText('In the inbox list')
    await expect(overlay).toContainText('No shortcut changes a release.')
    await overlay.getByRole('switch', { name: 'Single-key shortcuts' }).click()
    await page.keyboard.press('Escape')
    await expect(layer(page)).toHaveCount(0)

    await page.keyboard.press('?')
    await page.keyboard.press('g')
    await page.keyboard.press('i')
    await page.waitForTimeout(300)
    await expect(layer(page)).toHaveCount(0)
    await expect(page).toHaveURL(/\/settings\/checks/)

    // The account menu still opens the list, and the switch is where it was left.
    await page.getByRole('button', { name: 'Account' }).click()
    await page.getByRole('menuitem', { name: /Keyboard shortcuts/ }).click()
    await expect(layer(page).getByRole('switch', { name: 'Single-key shortcuts' })).not.toBeChecked()
  })

  test('the list keys are off with the rest', async ({ page }) => {
    await go(page, '/inbox')
    await page.evaluate(() => localStorage.setItem('torq.shortcuts', 'off'))
    await page.reload()
    await page.waitForSelector('h1')
    await settle(page)
    await row(page, 'my-app/12').focus()
    await page.keyboard.press('r')
    await page.waitForTimeout(300)
    await expect(row(page, 'my-app/12')).toHaveAttribute('data-state', 'open')
  })

  test('no key reaches a release', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    const writes: string[] = []
    page.on('request', (request) => request.method() !== 'GET' && writes.push(request.url()))
    for (const key of ['a', 'r', 'p', 's', 'j', 'k', 'Enter', 'g', 'u']) await page.keyboard.press(key)
    await page.waitForTimeout(300)
    expect(writes).toEqual([])
  })
})

test.describe('alerts on the charts', () => {
  test('an alert mark shows the critical triangle and links to its item', async ({ page }) => {
    test.skip(isPhone(page), 'on a phone the day’s events share a chip: the next test')
    await go(page, `/r/${IDS.NEW}`)
    const mark = page.locator('[data-chart="downloads"] .chart-mark').filter({ has: page.locator('.ev-crit') })
    await expect(mark).toHaveCount(1)
    await mark.focus()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/inbox\/my-app\/12/)
  })

  test('a chip that holds an alert shows the triangle before its count', async ({ page }) => {
    await fixClock(page.context())
    await signIn(page.context(), 'owner')
    await page.route(`**/v1/dash/releases/${IDS.NEW}?*`, async (route) => {
      const response = await route.fetch({ headers: { ...route.request().headers(), 'x-torq-now': NOW } })
      const body = await response.json()
      // Two more events on the day the alert opened: the three share one chip.
      for (const [index, time] of ['08:00:00', '09:30:00'].entries()) {
        body.events.push({
          id: 9000 + index,
          at: `2026-12-05T${time}.000Z`,
          actor: 'user:u-sam',
          actorName: 'Sam Rivera',
          action: 'release.rollout',
          target: IDS.NEW,
          detail: { from: 5, to: 10 },
        })
      }
      await route.fulfill({ response, json: body })
    })
    await page.goto(`${ORIGIN}/r/${IDS.NEW}`)
    await page.waitForSelector('h1')
    await settle(page)
    const chip = page.locator('[data-chart="downloads"] .chart-chip')
    await expect(chip).toHaveCount(1)
    await expect(chip.locator('.ev-crit')).toBeVisible()
    // The alert and the two events added (a narrow chart may fold in a neighbour too).
    await expect(chip).toHaveText(/\b[3-9]\b/)
  })

  test('the threshold line and its key are on the failure-rate chart', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    await expect(page.locator('.chart-key[data-kind="threshold"]')).toHaveText('Alert when the lower bound passes 5%')
  })
})

test.describe('Settings → Checks', () => {
  test('PUT with minimum launches under 20 is refused, and the field says why', async ({ page }) => {
    await go(page, '/settings/checks')
    const current = await (await page.request.get(`${ORIGIN}/v1/dash/check-settings`, { headers })).json()
    const body = (current as { kind: string }[]).map((s) => (s.kind === 'failure_rate' ? { ...s, minSample: 10 } : s))
    const refused = await page.request.put(`${ORIGIN}/v1/dash/check-settings`, { headers, data: body })
    expect(refused.status()).toBe(400)
    expect(((await refused.json()) as { error: string }).error).toBe('invalid_request')

    const puts: string[] = []
    page.on('request', (request) => request.method() === 'PUT' && puts.push(request.url()))
    const field = page.getByLabel('Minimum launches').first()
    await field.fill('10')
    await field.blur()
    await expect(page.getByText('Enter a whole number, 20 or more.')).toBeVisible()
    await page.getByRole('button', { name: 'Save changes' }).click()
    await page.waitForTimeout(300)
    expect(puts).toEqual([])
  })

  test('the other fields are checked when focus leaves them', async ({ page }) => {
    await go(page, '/settings/checks')
    const threshold = page.getByLabel('Threshold')
    await threshold.fill('0')
    await threshold.blur()
    await expect(page.getByText('Enter a percentage from 0.1 to 99.9.')).toBeVisible()
    const after = page.getByLabel('After').first()
    await after.fill('1.5')
    await after.blur()
    await expect(page.getByText('Enter a whole number, 1 or more.')).toBeVisible()
    await threshold.fill('7.5')
    await threshold.blur()
    await expect(page.getByText('Enter a percentage from 0.1 to 99.9.')).toHaveCount(0)
  })

  test('pressing Save straight from a wrong field checks it there, without the button moving away', async ({
    page,
  }) => {
    await go(page, '/settings/checks')
    const puts: string[] = []
    page.on('request', (request) => request.method() === 'PUT' && puts.push(request.url()))
    const save = page.locator('[data-action="save-checks"]')
    await page.getByLabel('Threshold').fill('0')
    await save.click()
    await expect(page.getByText('Enter a percentage from 0.1 to 99.9.')).toBeVisible()
    await expect(page.getByLabel('Threshold')).toBeFocused()
    // Without the fix the press blurs the field, its message pushes Save down, and the click misses: focus stays put.
    expect(puts).toEqual([])
  })

  test('Save changes sends every kind, shows the toast, and the chart line moves', async ({ page }) => {
    await go(page, '/settings/checks')
    await page.getByLabel('Threshold').fill('7.5')
    await page.getByLabel('Minimum launches').first().fill('80')
    await page.getByRole('switch', { name: 'Auto-pause check' }).click()
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect(toastText(page, 'Check settings saved.')).toBeVisible()
    const saved = (await (await page.request.get(`${ORIGIN}/v1/dash/check-settings`, { headers })).json()) as {
      kind: string
      threshold: number | null
      minSample: number | null
      autoPause: boolean
    }[]
    const failure = saved.find((s) => s.kind === 'failure_rate')!
    expect(failure).toMatchObject({ threshold: 0.075, minSample: 80, autoPause: true })
    await page.goto(`${ORIGIN}/r/${IDS.NEW}`)
    await page.waitForSelector('h1')
    await settle(page)
    await expect(page.locator('.chart-key[data-kind="threshold"]')).toHaveText('Alert when the lower bound passes 7.5%')
  })

  test('Save changes stays off until something changes, and goes off again when it is put back and after a save', async ({
    page,
  }) => {
    await go(page, '/settings/checks')
    const save = page.locator('[data-action="save-checks"]')
    const threshold = page.getByLabel('Threshold')
    const original = await threshold.inputValue()
    await expect(save).toHaveAttribute('aria-disabled', 'true')

    await threshold.fill('7.5')
    await expect(save).not.toHaveAttribute('aria-disabled', 'true')
    await threshold.fill(original)
    await expect(save).toHaveAttribute('aria-disabled', 'true')

    // A switch counts too.
    const autoPause = page.getByRole('switch', { name: 'Auto-pause check' })
    await autoPause.click()
    await expect(save).not.toHaveAttribute('aria-disabled', 'true')
    await autoPause.click()
    await expect(save).toHaveAttribute('aria-disabled', 'true')

    await threshold.fill('7.5')
    await save.click()
    await expect(toastText(page, 'Check settings saved.')).toBeVisible()
    await expect(threshold).toHaveValue('7.5')
    await expect(save).toHaveAttribute('aria-disabled', 'true')
  })

  test('a switched-off check keeps its inputs, disabled', async ({ page }) => {
    await go(page, '/settings/checks')
    const row = page.locator('[data-kind="regression"]')
    await expect(row.getByLabel('Minimum launches')).toBeEnabled()
    await row.getByRole('switch').click()
    await expect(row.getByLabel('Minimum launches')).toBeDisabled()
    await expect(row.getByLabel('Minimum launches')).toHaveValue('50')
  })

  test('a server refusal is said in a row above Save changes', async ({ page }) => {
    await go(page, '/settings/checks')
    await page.route('**/v1/dash/check-settings', async (route) => {
      if (route.request().method() !== 'PUT') return route.fallback()
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'invalid_request', message: 'failure_rate: threshold must be a fraction.' }),
      })
    })
    await page.getByRole('switch', { name: 'Auto-pause check' }).click()
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect(page.getByRole('alert')).toContainText('Couldn’t save the check settings. Failure_rate: threshold')
  })

  test('only an owner opens it', async ({ page }) => {
    await go(page, '/settings/checks', 'viewer')
    await expect(page.getByRole('heading', { name: 'Your role can’t open this.' })).toBeVisible()
  })
})
