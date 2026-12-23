/**
 * The notification pages (docs/designs/notifications.md, section 9). Most tests read the API from
 * tests/notify-mock.ts, which also turns the feature on, so they run the same against any server. The last tests have
 * the mock report it off, which is that a deployment without the feature has no link, no `notifier` role and no page.
 * Every key, secret and host in the
 * tests is made up, and the tests look for each secret where it must not be.
 */
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  FAKE_P8,
  FAKE_PUBLIC_KEY,
  FAKE_WEBHOOK_SECRET,
  FINGERPRINT,
  mockNotify,
  mockNotifyOff,
  type MockOptions,
  type NotifyMock,
} from './notify-mock'
import { ORIGIN, fixClock, layer, settle, signIn } from './screens'

const confirm = (page: Page) => layer(page).locator('[data-slot="confirm"]')
const toast = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text })
/** What a member sees: the table row on a desktop, the card on a phone. */
const row = (page: Page, text: string | RegExp): Locator =>
  page.locator('tr:visible, li:visible').filter({ hasText: text }).last()
const phone = (page: Page) => (page.viewportSize()?.width ?? 1280) < 640
const writes = (api: NotifyMock) => api.calls.filter((c) => c.method !== 'GET')

async function go(
  page: Page,
  path: string,
  options: MockOptions & { role?: 'owner' | 'viewer' | 'releaser' } = {},
): Promise<NotifyMock> {
  const { role: seen, ...mockOptions } = options
  // A releaser is the owner's session with a role patched into `me`: the notification routes are mocked.
  const api = await mockNotify(page, { ...mockOptions, role: seen === 'releaser' ? 'releaser' : undefined })
  await fixClock(page.context())
  await signIn(page.context(), seen === 'viewer' ? 'viewer' : 'owner')
  await page.goto(`${ORIGIN}${path}`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
  return api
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

const logs = (page: Page): string[] => {
  const logged: string[] = []
  page.on('console', (message) => logged.push(message.text()))
  return logged
}

test.describe('with notifications on', () => {
  test('the top bar links to Notifications, and its tabs keep the page from scrolling sideways', async ({ page }) => {
    await go(page, '/notifications')
    // The phone has the link in its menu sheet; a wider screen has it in the top bar.
    if (phone(page)) {
      await page.getByRole('button', { name: 'Open menu' }).click()
      await expect(layer(page).getByRole('link', { name: 'Notifications', exact: true })).toBeVisible()
      await page.keyboard.press('Escape')
    } else {
      await expect(
        page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Notifications' }),
      ).toBeVisible()
    }
    await expect(page.getByRole('heading', { name: 'Notifications', level: 1 })).toBeVisible()
    const tabs = page.getByRole('navigation', { name: 'Notifications sections' })
    for (const name of ['Workflows', 'Messages', 'Installs', 'Send', 'Settings']) {
      await expect(tabs.getByRole('link', { name })).toBeVisible()
    }
    await expect(tabs.getByRole('link', { name: 'Workflows' })).toHaveAttribute('aria-current', 'page')
    // The page itself never scrolls sideways: only the tab strip may.
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    expect(overflow).toBeLessThanOrEqual(0)
  })

  test('the top bar does not scroll sideways at 720 px wide with the new link', async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 900 })
    await go(page, '/notifications')
    const bar = await page.evaluate(() => {
      const header = document.querySelector('header')
      return header ? header.scrollWidth - header.clientWidth : 0
    })
    expect(bar).toBeLessThanOrEqual(0)
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    expect(overflow).toBeLessThanOrEqual(0)
  })

  test('Workflows lists each one with its version and state, and a workflow opens its versions', async ({ page }) => {
    const api = await go(page, '/notifications')
    await expect(row(page, 'order-shipped')).toContainText('v2')
    await expect(row(page, 'order-shipped')).toContainText('Active')
    await expect(row(page, 'old-promo')).toContainText('Off')
    expect(api.calls[0]).toBeDefined()
    // Workflows change from the project folder: the page has no switch.
    await expect(page.getByRole('switch')).toHaveCount(0)
    await row(page, 'order-shipped').getByRole('link', { name: 'order-shipped' }).click()
    await expect(page).toHaveURL(/\/notifications\/workflows\/order-shipped/)
    await expect(page.getByRole('link', { name: 'Send…' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Versions' })).toBeVisible()
    await expect(row(page, 'v2')).toContainText('Shown')
    // The definition of the current version shows, and another version can be shown.
    await expect(page.locator('pre')).toContainText('Order {{ data.orderId }} shipped')
    await expect(page.getByText('Workflows change from your project folder.')).toBeVisible()
    await page.getByRole('button', { name: 'Show version 1' }).locator('visible=true').click()
    await expect(page.locator('pre')).toContainText('Your order is on its way.')
    expect(writes(api)).toEqual([])
  })

  test('Workflows says so when there are none', async ({ page }) => {
    await go(page, '/notifications', { workflows: [] })
    await expect(page.getByRole('heading', { name: 'No workflows yet' })).toBeVisible()
  })

  test('a failed load shows the error in its panel, and Retry loads it again', async ({ page }) => {
    const api = await mockNotify(page)
    api.fail.workflows = 500
    await fixClock(page.context())
    await signIn(page.context(), 'owner')
    await page.goto(`${ORIGIN}/notifications`)
    await page.waitForSelector('h1')
    await expect(page.getByText('Couldn’t load the workflows.')).toBeVisible()
    api.fail.workflows = undefined
    await page.getByRole('button', { name: /Retry|Try again/ }).click()
    await expect(row(page, 'order-shipped')).toBeVisible()
  })

  test('Messages filters by workflow, status and recipient, and loads more by cursor', async ({ page }) => {
    const api = await go(page, '/notifications/messages')
    // The first page holds three; Load more asks for the next with the cursor.
    await expect(row(page, 'msg-1').or(row(page, 'Sent').first())).toBeVisible()
    // Opened: the time of the first tap, and nothing for a message nobody opened.
    await expect(page.locator('[data-message="msg-1"] time[datetime="2026-12-05T11:52:00.000Z"]:visible')).toHaveCount(
      1,
    )
    await expect(page.locator('[data-message="msg-2"] time:visible')).toHaveCount(1)
    await expect(page.getByRole('button', { name: 'Load more' })).toBeVisible()
    await page.getByRole('button', { name: 'Load more' }).click()
    await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0)
    expect(api.calls.filter((c) => c.path === '/messages').length).toBe(2)

    await page.getByLabel('Status').selectOption('undelivered')
    await expect(page).toHaveURL(/status=undelivered/)
    await expect(page.locator('[data-status="undelivered"]:visible')).toHaveCount(1)
    await expect(page.locator('[data-status="sent"]:visible')).toHaveCount(0)

    await page.getByLabel('Status').selectOption('')
    await page.getByLabel('Workflow').selectOption('weekly-digest')
    await expect(page).toHaveURL(/workflow=weekly-digest/)
    await expect(page.locator('[data-status]:visible')).toHaveCount(1)

    await page.getByLabel('Workflow').selectOption('')
    // The recipient box applies when it loses focus.
    await page.getByLabel('Recipient').fill('sam')
    await page.getByLabel('Recipient').blur()
    await expect(page.getByText('Start with u: for a user or i: for an install.')).toBeVisible()
    await page.getByLabel('Recipient').fill('u:sam')
    await page.getByLabel('Recipient').blur()
    await expect(page.getByText('Start with u: for a user or i: for an install.')).toHaveCount(0)
    await expect(page).toHaveURL(/recipient=u%3Asam|recipient=u:sam/)
  })

  test('a message opens its facts and the delivery of each install', async ({ page }) => {
    await go(page, '/notifications/messages/msg-2')
    await expect(page.getByRole('heading', { name: 'Messages', level: 1 }).or(page.locator('h1'))).toBeVisible()
    await expect(page.locator('[data-status="undelivered"]').first()).toContainText('Not delivered')
    await expect(page.getByText('token_unregistered').first()).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Deliveries' })).toBeVisible()
    await expect(row(page, 'ins-1')).toContainText('APNs')
    await expect(row(page, 'ins-2')).toContainText('FCM')
    await expect(row(page, 'ins-1')).toContainText('Not delivered')
  })

  test('a message that is gone says so', async ({ page }) => {
    await go(page, '/notifications/messages/msg-missing')
    await expect(page.getByText('This message is gone.')).toBeVisible()
  })

  test('an inbox message has no deliveries', async ({ page }) => {
    await go(page, '/notifications/messages/msg-4')
    await expect(page.getByText('Nothing was pushed for this message.')).toBeVisible()
  })

  test('Installs searches by user and by install, and an owner erases an install after a confirmation', async ({
    page,
  }) => {
    const api = await go(page, '/notifications/installs')
    await expect(row(page, 'ins-1')).toContainText('iOS')
    await expect(row(page, 'ins-3')).toContainText('Not signed in')
    // The phone's card holds the platform, the user and the version; the table adds the token's state.
    if (!phone(page)) await expect(row(page, 'ins-4')).toContainText('Token refused')

    await page.getByLabel('User').fill('sam')
    await page.getByRole('button', { name: 'Search' }).click()
    await expect(page).toHaveURL(/user=sam/)
    await expect(row(page, 'ins-2')).toBeVisible()
    await expect(row(page, 'ins-4')).toHaveCount(0)
    expect(api.calls.some((c) => c.path === '/installs' && c.body === null)).toBe(true)

    // Erase install: asked first, says it can't be undone, Cancel sends nothing.
    await row(page, 'ins-2').getByRole('button', { name: 'Actions for ins-2' }).click()
    await page.getByRole('menuitem', { name: 'Erase install…' }).click()
    await expect(layer(page).getByRole('heading', { name: 'Erase install' })).toBeVisible()
    await expect(layer(page)).toContainText('can’t be undone')
    await layer(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(layer(page)).toHaveCount(0)
    expect(writes(api)).toEqual([])

    await row(page, 'ins-2').getByRole('button', { name: 'Actions for ins-2' }).click()
    await page.getByRole('menuitem', { name: 'Erase install…' }).click()
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)
    expect(writes(api)).toEqual([{ method: 'DELETE', path: '/installs/ins-2', body: null }])
    await expect(toast(page, 'Erased.')).toBeVisible()
  })

  test('an owner erases a user and every install of theirs', async ({ page }) => {
    const api = await go(page, '/notifications/installs')
    await row(page, 'ins-1').getByRole('button', { name: 'Actions for ins-1' }).click()
    await page.getByRole('menuitem', { name: 'Erase user…' }).click()
    await expect(layer(page).getByRole('heading', { name: 'Erase user' })).toBeVisible()
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)
    expect(writes(api)).toEqual([{ method: 'DELETE', path: '/users/sam', body: null }])
  })

  test('a releaser sees installs but has no Erase', async ({ page }) => {
    const api = await go(page, '/notifications/installs', { role: 'releaser' })
    await expect(row(page, 'ins-1')).toBeVisible()
    await expect(page.getByRole('button', { name: /Actions for/ })).toHaveCount(0)
    await expect(page.getByText(/Erase/)).toHaveCount(0)
    expect(writes(api)).toEqual([])
  })

  test('Installs says so when there are none', async ({ page }) => {
    await go(page, '/notifications/installs', { installs: [] })
    await expect(page.getByRole('heading', { name: 'No installs yet' })).toBeVisible()
  })

  test('Send to a list of recipients asks first and sends them with the data', async ({ page }) => {
    const api = await go(page, '/notifications/send')
    await page.getByLabel('Workflow', { exact: true }).selectOption('order-shipped')
    // The preview renders plain outputs against the workflow's sample, as the server would.
    await expect(page.locator('[data-preview="push"] [data-field="title"]')).toHaveText('Order 1042 shipped')
    await expect(page.locator('[data-preview="push"] [data-field="body"]')).toHaveText('Blue shirt is on its way, Sam.')

    // Nothing to send to: refused in the page, no request leaves.
    await page.locator('[data-action="send"]').click()
    await expect(page.getByText('Add at least one recipient.')).toBeVisible()
    expect(writes(api)).toEqual([])

    await page.getByLabel('Recipients', { exact: true }).fill('sam\npriya\ni:ins-3')
    await expect(page.locator('[data-slot="recipient-count"]')).toHaveText('3 recipients')
    await page.getByLabel('Data').fill('{"orderId": "2001", "item": "Red hat"}')
    await expect(page.locator('[data-preview="push"] [data-field="title"]')).toHaveText('Order 2001 shipped')
    await page.locator('[data-action="send"]').click()
    await expect(layer(page).getByRole('heading', { name: 'Send to everyone listed?' })).toBeVisible()
    await expect(layer(page)).toContainText('3 recipients get this now.')
    // Cancel sends nothing.
    await layer(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(layer(page)).toHaveCount(0)
    expect(writes(api)).toEqual([])

    await page.locator('[data-action="send"]').click()
    await confirm(page).click()
    await expect(page.locator('[data-slot="sent"]')).toContainText('3 runs started.')
    const sent = writes(api)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toEqual({
      method: 'POST',
      path: '/workflows/order-shipped/trigger',
      body: { recipients: ['sam', 'priya', { install: 'ins-3' }], data: { orderId: '2001', item: 'Red hat' } },
    })
    expect(api.idempotencyKeys).toHaveLength(1)

    // Send another: the form is new, its dialog closes, and the next send is a new trigger with a new key.
    await page.getByRole('button', { name: 'Send another' }).click()
    await page.getByLabel('Recipients', { exact: true }).fill('sam')
    await page.locator('[data-action="send"]').click()
    await layer(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(layer(page)).toHaveCount(0)
    await page.locator('[data-action="send"]').click()
    await confirm(page).click()
    await expect(page.locator('[data-slot="sent"]')).toContainText('1 run started.')
    expect(writes(api)).toHaveLength(2)
    expect(api.idempotencyKeys).toHaveLength(2)
    expect(api.idempotencyKeys[1]).not.toBe(api.idempotencyKeys[0])
  })

  test('Send to an audience shows the count, and over 1,000 asks for confirmation that carries the count', async ({
    page,
  }) => {
    const api = await go(page, '/notifications/send?workflow=order-shipped', {
      audience: { recipients: 1500, installs: 1800 },
    })
    await page
      .getByRole('radio', { name: 'Audience' })
      .or(page.getByRole('button', { name: 'Audience' }))
      .first()
      .click()
    await page.getByLabel('Platform').selectOption('ios')
    await expect(page.locator('[data-slot="audience-count"]')).toContainText('1,500 recipients on 1,800 installs.')
    await expect(page.locator('[data-slot="audience-count"]')).toContainText('More than 1,000 recipients')
    const asked = api.calls.filter((c) => c.path === '/audience/count')
    expect(asked.at(-1)!.body).toEqual({ audience: { platform: 'ios' } })

    await page.locator('[data-action="send"]').click()
    await expect(layer(page).getByRole('heading', { name: 'Send to 1,500 recipients?' })).toBeVisible()
    await expect(layer(page)).toContainText('1,500 recipients on 1,800 installs get this now.')
    await expect(layer(page)).toContainText('more than 1,000')
    await expect(confirm(page)).toContainText('Send to 1,500')
    expect(writes(api).filter((c) => c.path.endsWith('/trigger'))).toHaveLength(0)

    await confirm(page).click()
    await expect(page.locator('[data-slot="sent"]')).toBeVisible()
    await expect(page.locator('[data-slot="resolving"]')).toContainText('1,500 recipients found')
    const trigger = writes(api).find((c) => c.path.endsWith('/trigger'))!
    expect(trigger.body).toEqual({ audience: { platform: 'ios' }, data: {}, confirm: 1500 })
  })

  test('an audience under 1,000 asks too, in plain words, and an empty audience is refused', async ({ page }) => {
    const api = await go(page, '/notifications/send?workflow=order-shipped')
    await page
      .getByRole('radio', { name: 'Audience' })
      .or(page.getByRole('button', { name: 'Audience' }))
      .first()
      .click()
    await page.locator('[data-action="send"]').click()
    await expect(page.getByText('Add at least one filter.')).toBeVisible()
    await page.getByLabel('Platform').selectOption('android')
    await expect(page.locator('[data-slot="audience-count"]')).toContainText('240 recipients on 310 installs.')
    await expect(page.locator('[data-slot="audience-count"]')).not.toContainText('More than 1,000')
    await page.locator('[data-action="send"]').click()
    await expect(layer(page).getByRole('heading', { name: 'Send to everyone listed?' })).toBeVisible()
    await expect(layer(page)).not.toContainText('more than 1,000')
    await confirm(page).click()
    await expect(page.locator('[data-slot="sent"]')).toBeVisible()
    expect(writes(api).find((c) => c.path.endsWith('/trigger'))!.body).toEqual({
      audience: { platform: 'android' },
      data: {},
      confirm: 240,
    })
  })

  test('a viewer can read the pages but not send', async ({ page }) => {
    await go(page, '/notifications/send', { role: 'viewer' })
    await expect(page.getByText('Releasers and owners can send.')).toBeVisible()
    await expect(page.locator('[data-action="send"]')).toHaveCount(0)
  })

  test('Settings: an uploaded APNs key shows its fingerprint and the breaker closes', async ({ page }) => {
    const logged = logs(page)
    const api = await go(page, '/notifications/settings')
    await expect(row(page, 'APNs')).toContainText('0a1b2c3d4e5f6071')
    await expect(row(page, 'APNs').locator('[data-slot="badge"][data-state="open"]')).toBeVisible()
    await expect(row(page, 'FCM').locator('[data-slot="badge"][data-state="closed"]')).toBeVisible()

    await page.locator('[data-action="add-apns"]').click()
    await expect(layer(page).getByRole('heading', { name: 'Add APNs key' })).toBeVisible()
    // An empty form is refused in the dialog, and no request leaves.
    await confirm(page).click()
    await expect(layer(page).getByText('Add the key file, or paste its text.')).toBeVisible()
    expect(writes(api)).toEqual([])

    await layer(page).getByLabel('Key file').fill(FAKE_P8)
    await layer(page).getByLabel('Key ID').fill('FAKEKEY999')
    await layer(page).getByLabel('Team ID').fill('FAKETEAM99')
    await layer(page).getByLabel('Bundle ID').fill('com.example.fake')
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)
    await expect(toast(page, FINGERPRINT)).toBeVisible()

    const put = writes(api)[0]!
    expect(put.method).toBe('PUT')
    expect(put.path).toBe('/credentials/apns')
    expect(put.body).toMatchObject({ keyId: 'FAKEKEY999', teamId: 'FAKETEAM99', topic: 'com.example.fake' })
    // The list reloads: the new fingerprint, and the breaker is closed.
    await expect(row(page, 'APNs')).toContainText(FINGERPRINT)
    await expect(row(page, 'APNs').locator('[data-slot="badge"][data-state="closed"]')).toBeVisible()
    await expect(row(page, 'APNs').locator('[data-slot="badge"][data-state="open"]')).toHaveCount(0)
    // The key text is never shown again.
    await expectNowhere(page, logged, [FAKE_P8, 'FAKEFAKEFAKEFAKE'])
  })

  test('Settings: a credential is removed after a confirmation', async ({ page }) => {
    const api = await go(page, '/notifications/settings')
    await row(page, 'FCM')
      .getByRole('button', { name: /Actions for/ })
      .click()
    await page.getByRole('menuitem', { name: 'Remove credential…' }).click()
    await expect(layer(page).getByRole('heading', { name: 'Remove credential' })).toBeVisible()
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)
    expect(writes(api)).toEqual([{ method: 'DELETE', path: '/credentials/fcm', body: null }])
  })

  test('Settings: removing an APNs key says it removes every environment', async ({ page }) => {
    await go(page, '/notifications/settings')
    await row(page, 'APNs')
      .first()
      .getByRole('button', { name: /Actions for/ })
      .click()
    await page.getByRole('menuitem', { name: 'Remove credential…' }).click()
    await expect(layer(page)).toContainText('APNs, every environment')
    await expect(layer(page)).toContainText('for every environment of this app')
  })

  test('Settings: a user key is added, and a key is retired after a confirmation', async ({ page }) => {
    const api = await go(page, '/notifications/settings')
    await expect(row(page, 'k-2026-12')).toContainText('Active')
    await expect(row(page, 'k-2026-09')).toContainText('Retired')

    await page.getByRole('button', { name: 'Add key…' }).click()
    await expect(layer(page).getByRole('heading', { name: 'Add user key' })).toBeVisible()
    await layer(page).getByLabel('Public key').fill('not a key')
    await confirm(page).click()
    await expect(layer(page).getByText('Paste the public key, not the private one.')).toBeVisible()
    expect(writes(api)).toEqual([])
    await layer(page).getByLabel('Public key').fill(FAKE_PUBLIC_KEY)
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)
    expect(writes(api)[0]).toEqual({ method: 'POST', path: '/keys', body: { publicKeyPem: FAKE_PUBLIC_KEY } })
    await expect(row(page, 'k-new-2')).toContainText('Active')

    await row(page, 'k-2026-12')
      .getByRole('button', { name: /Actions for/ })
      .click()
    await page.getByRole('menuitem', { name: 'Retire key…' }).click()
    await expect(layer(page)).toContainText('User tokens signed with it stop working at once.')
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)
    expect(writes(api).at(-1)).toEqual({ method: 'POST', path: '/keys/k-2026-12/retire', body: {} })
  })

  test('Settings: a webhook shows its secret once, and only its host after', async ({ page }) => {
    const logged = logs(page)
    const api = await go(page, '/notifications/settings')
    await expect(row(page, 'hooks.example.com')).toContainText('3 events')
    await expect(row(page, 'pager.example.com')).toContainText('http_500')

    await page.getByRole('button', { name: 'Add webhook…' }).click()
    await expect(layer(page).getByRole('heading', { name: 'Add webhook' })).toBeVisible()
    for (const box of await layer(page).getByRole('checkbox').all()) await box.uncheck()
    await layer(page).getByLabel('URL').fill('http://insecure.example.com/hook')
    await confirm(page).click()
    await expect(layer(page).getByText('Use a link that starts with https://.')).toBeVisible()
    await expect(layer(page).getByText('Choose at least one.')).toBeVisible()
    expect(writes(api)).toEqual([])

    await layer(page).getByLabel('URL').fill('https://events.example.com/secret-path-FAKE')
    await layer(page).getByRole('checkbox', { name: 'message.sent' }).check()
    await layer(page).getByRole('checkbox', { name: 'run.failed' }).check()
    await confirm(page).click()
    await expect(layer(page).getByRole('heading', { name: 'Webhook added' })).toBeVisible()
    await expect(layer(page).getByLabel('Secret')).toHaveValue(FAKE_WEBHOOK_SECRET)
    expect(writes(api)[0]).toEqual({
      method: 'POST',
      path: '/webhooks',
      body: { url: 'https://events.example.com/secret-path-FAKE', events: ['message.sent', 'run.failed'] },
    })
    // Done, once its tap guard has passed.
    await page.waitForTimeout(500)
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)

    // The list shows the host only, and the secret is in no part of the page.
    await expect(row(page, 'events.example.com')).toBeVisible()
    await expectNowhere(page, logged, [FAKE_WEBHOOK_SECRET, 'secret-path-FAKE'])
  })

  test('Settings: a webhook gets a test, and is removed after a confirmation', async ({ page }) => {
    const api = await go(page, '/notifications/settings')
    await row(page, 'hooks.example.com')
      .getByRole('button', { name: /Actions for/ })
      .click()
    await page.getByRole('menuitem', { name: 'Send test' }).click()
    await expect(toast(page, 'hooks.example.com answered 200.')).toBeVisible()
    expect(writes(api)).toEqual([{ method: 'POST', path: '/webhooks/hook-1/test', body: {} }])

    await row(page, 'hooks.example.com')
      .getByRole('button', { name: /Actions for/ })
      .click()
    await page.getByRole('menuitem', { name: 'Remove webhook…' }).click()
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)
    expect(writes(api).at(-1)).toEqual({ method: 'DELETE', path: '/webhooks/hook-1', body: null })
  })

  test('Settings is for owners: a releaser is told so and nothing is asked of the API', async ({ page }) => {
    const api = await go(page, '/notifications/settings', { role: 'releaser' })
    await expect(page.getByText('Owners can manage credentials, user keys and webhooks.')).toBeVisible()
    expect(api.calls.filter((c) => c.path.startsWith('/credentials') || c.path.startsWith('/keys'))).toEqual([])
  })

  test('the token form offers the notifier role', async ({ page }) => {
    await mockNotify(page)
    await fixClock(page.context())
    await signIn(page.context(), 'owner')
    await page.goto(`${ORIGIN}/settings/tokens`)
    await page.waitForSelector('h1')
    await settle(page)
    await page.locator('[data-action="create-service-token"]:visible').click()
    await expect(layer(page).getByRole('radio', { name: /Notifier/ })).toBeVisible()
    await expect(layer(page).getByText('Can send notifications and nothing else.')).toBeVisible()
  })
})

test.describe('without the feature, as a Cloudflare server answers', () => {
  test('there is no link, no page and no notifier role', async ({ page }) => {
    await mockNotifyOff(page)
    await fixClock(page.context())
    await signIn(page.context(), 'owner')
    await page.goto(`${ORIGIN}/`)
    await page.waitForSelector('h1')
    await settle(page)
    await expect(page.getByRole('link', { name: 'Notifications', exact: true })).toHaveCount(0)

    await page.goto(`${ORIGIN}/notifications`)
    await expect(page.getByText('Nothing at this address')).toBeVisible()
    await page.goto(`${ORIGIN}/notifications/send`)
    await expect(page.getByText('Nothing at this address')).toBeVisible()

    await page.goto(`${ORIGIN}/settings/tokens`)
    await page.waitForSelector('h1')
    await settle(page)
    await page.locator('[data-action="create-service-token"]:visible').click()
    await expect(layer(page).getByRole('radio', { name: /Viewer/ })).toBeVisible()
    await expect(layer(page).getByRole('radio', { name: /Notifier/ })).toHaveCount(0)
  })
})
