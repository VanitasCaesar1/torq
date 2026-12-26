/**
 * Settings → Tokens (docs/designs/dashboard.md, Settings; Tokens and `torq login`). Most tests read the API from
 * tests/tokens-mock.ts, which answers the way the server does and keeps every request. The last tests use the real
 * server, to check that the screen and the server agree on the shapes, on what an owner may do, and on what a revoked
 * token gets. Every token value in the mocked tests is made up.
 */
import { expect, test, type Locator, type Page } from '@playwright/test'
import { resetDb } from './fixtures/reset'
import { NOW, ORIGIN, fixClock, layer, settle, signIn } from './screens'
import { FAKE_SERVICE_TOKEN, FAKE_TOKEN, mockTokens } from './tokens-mock'

const confirm = (page: Page) => layer(page).locator('[data-slot="confirm"]')
const toast = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text })
/** What a member sees: the table on a desktop, the cards on a phone. */
const seen = (locator: Locator) => locator.locator('visible=true')
const phone = (page: Page) => (page.viewportSize()?.width ?? 1280) < 640

async function go(page: Page, role: 'owner' | 'viewer' = 'owner'): Promise<void> {
  await fixClock(page.context())
  await signIn(page.context(), role)
  await page.goto(`${ORIGIN}/settings/tokens`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
}

const headerAction = (page: Page, id: 'create-token' | 'create-service-token') =>
  page.locator(`[data-action="${id}"]:visible`).first()

/** Opens the personal dialog, types a label and sends it. The dialog is then on "Token created". */
async function createPersonal(page: Page, label: string): Promise<void> {
  await headerAction(page, 'create-token').click()
  await layer(page).getByLabel('Label').fill(label)
  await confirm(page).click()
  await created(page)
}

/** Waits for "Token created" and for the focus on its copy button, which comes as the tap guard's time starts. */
async function created(page: Page): Promise<void> {
  await expect(layer(page).getByRole('heading', { name: 'Token created' })).toBeVisible()
  await expect(layer(page).getByRole('button', { name: 'Copy token' })).toBeFocused()
}

/** Closes "Token created" the way a member does: `Done`, once its tap guard has passed. */
async function finish(page: Page): Promise<void> {
  await page.waitForTimeout(500)
  await confirm(page).click()
  await expect(layer(page)).toHaveCount(0)
}

test.describe('with the API mocked', () => {
  test('lists a member’s personal tokens, and an owner’s service tokens under them', async ({ page }) => {
    await mockTokens(page)
    await go(page)
    const personal = page.getByRole('region', { name: 'Personal tokens' })
    await expect(seen(personal.getByText('laptop'))).toBeVisible()
    await expect(seen(personal.getByText('work-mac'))).toBeVisible()
    // Never used reads "Never" in the table and "last used never" on a card.
    await expect(seen(personal.getByText(phone(page) ? /last used never/ : 'Never'))).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Service tokens', exact: true })).toBeVisible()
    const service = page.getByRole('region', { name: 'Service tokens' })
    await expect(seen(service.getByText('svc:github-actions'))).toBeVisible()
    await expect(seen(service.getByText('svc:dashboard-read'))).toBeVisible()
    if (!phone(page)) {
      await expect(service.getByRole('row', { name: /svc:github-actions/ })).toContainText('Releaser')
      await expect(service.getByRole('row', { name: /svc:github-actions/ })).toContainText('Sam Rivera')
      await expect(service.getByRole('row', { name: /svc:dashboard-read/ })).toContainText('Viewer')
      await expect(service.getByRole('row', { name: /svc:dashboard-read/ })).toContainText('Priya Nair')
    }
  })

  test('Create token… makes a personal token, shows it once, and lists it', async ({ page }) => {
    const api = await mockTokens(page)
    await go(page)
    await headerAction(page, 'create-token').click()
    await expect(layer(page).getByRole('heading', { name: 'Create personal token' })).toBeVisible()
    await expect(layer(page).getByText('For example, the machine it lives on.')).toBeVisible()
    // A personal token has no role to choose.
    await expect(layer(page).getByRole('radio')).toHaveCount(0)

    // An empty label is refused in the dialog, and no request leaves.
    await confirm(page).click()
    await expect(layer(page).getByText('Enter a label.')).toBeVisible()
    expect(api.calls.filter((c) => c.method === 'POST')).toHaveLength(0)

    await layer(page).getByLabel('Label').fill('  ci-laptop  ')
    await expect(layer(page).getByText('Enter a label.')).toHaveCount(0)
    await confirm(page).click()
    await expect(layer(page).getByRole('heading', { name: 'Token created' })).toBeVisible()
    // The label goes to the server trimmed, with no role.
    expect(api.calls.find((c) => c.method === 'POST')!.body).toEqual({ kind: 'pat', label: 'ci-laptop' })

    await expect(layer(page).getByLabel('Token')).toHaveValue(FAKE_TOKEN)
    await expect(layer(page).locator('p').filter({ hasText: 'Shown once.' })).toContainText('torq login')
    await expect(layer(page).locator('p').filter({ hasText: 'Shown once.' })).toContainText('TORQ_TOKEN')
    await expect(layer(page).getByRole('button', { name: 'Copy token' })).toBeVisible()
    // The one button is Done.
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toHaveCount(0)
    await finish(page)

    const personal = page.getByRole('region', { name: 'Personal tokens' })
    await expect(seen(personal.getByText('ci-laptop'))).toBeVisible()
  })

  test('Copy token puts the token on the clipboard', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'WebKit gives the clipboard to the page only on a real gesture')
    await mockTokens(page)
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await go(page)
    await createPersonal(page, 'laptop')
    await layer(page).getByRole('button', { name: 'Copy token' }).click()
    await expect(toast(page, 'Copied')).toBeVisible()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(FAKE_TOKEN)
  })

  test('an owner makes a service token with a role, and its line says CI', async ({ page }) => {
    const api = await mockTokens(page)
    await go(page)
    await headerAction(page, 'create-service-token').click()
    await expect(layer(page).getByRole('heading', { name: 'Create service token' })).toBeVisible()
    // The least privilege is chosen at first.
    await expect(layer(page).getByRole('radio', { name: /Viewer/ })).toBeChecked()
    await expect(layer(page).getByText('Can read everything.')).toBeVisible()
    await expect(layer(page).getByText('Can publish, raise, pause, stop and roll back.')).toBeVisible()
    await layer(page)
      .getByRole('radio', { name: /Releaser/ })
      .check()
    await layer(page).getByLabel('Label').fill('release-bot')
    await confirm(page).click()
    await expect(layer(page).getByRole('heading', { name: 'Token created' })).toBeVisible()
    expect(api.calls.find((c) => c.method === 'POST')!.body).toEqual({
      kind: 'svc',
      label: 'release-bot',
      role: 'releaser',
    })
    await expect(layer(page).getByLabel('Token')).toHaveValue(FAKE_SERVICE_TOKEN)
    await expect(layer(page).locator('p').filter({ hasText: 'Shown once.' })).toHaveText(
      'Shown once. Set it as TORQ_TOKEN in CI.',
    )
    await finish(page)
    const service = page.getByRole('region', { name: 'Service tokens' })
    await expect(seen(service.getByText('svc:release-bot'))).toBeVisible()
  })

  test('someone who isn’t an owner has personal tokens and no service tokens', async ({ page }) => {
    const api = await mockTokens(page, { role: 'viewer' })
    await go(page, 'viewer')
    await expect(page.getByRole('region', { name: 'Personal tokens' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Service tokens', exact: true })).toHaveCount(0)
    await expect(page.locator('[data-action="create-service-token"]')).toHaveCount(0)
    await expect(page.getByText('svc:github-actions')).toHaveCount(0)
    // A viewer can still make a personal token.
    await createPersonal(page, 'laptop')
    expect(api.calls.find((c) => c.method === 'POST')!.body).toEqual({ kind: 'pat', label: 'laptop' })
    await finish(page)
  })

  test('the token is shown once: it can’t be dismissed by accident, and it is gone after Done', async ({ page }) => {
    await mockTokens(page)
    const logged: string[] = []
    page.on('console', (message) => logged.push(message.text()))
    page.on('pageerror', (error) => logged.push(error.message))
    await go(page)
    await createPersonal(page, 'laptop')

    // Escape and a click outside do nothing in this state.
    await page.keyboard.press('Escape')
    await page.mouse.click(2, 2)
    await page.waitForTimeout(300)
    await expect(layer(page).getByLabel('Token')).toHaveValue(FAKE_TOKEN)

    await finish(page)

    // Nothing of it is left: not in the page, not in storage, not in the console, not in the list's answer.
    expect(await page.content()).not.toContain(FAKE_TOKEN)
    const stored = await page.evaluate(() =>
      JSON.stringify([
        Object.entries(localStorage),
        Object.entries(sessionStorage),
        document.cookie,
        performance.getEntriesByType('resource').map((entry) => entry.name),
      ]),
    )
    expect(stored).not.toContain('FAKE0fake1')
    expect(logged.join('\n')).not.toContain('FAKE0fake1')
    const list = await page.evaluate(async () => (await fetch('/v1/dash/tokens')).text())
    expect(list).not.toContain('FAKE0fake1')

    // The next dialog starts from the form, with nothing in it.
    await headerAction(page, 'create-token').click()
    await expect(layer(page).getByLabel('Label')).toHaveValue('')
    await expect(layer(page).getByLabel('Token')).toHaveCount(0)
  })

  test('Revoke token… asks first, says what it does, and removes the row', async ({ page }) => {
    const api = await mockTokens(page)
    await go(page)
    await page.getByRole('button', { name: 'Actions for laptop' }).click()
    await page.getByRole('menuitem', { name: 'Revoke token…' }).click()
    await expect(layer(page).getByRole('heading', { name: 'Revoke token?' })).toBeVisible()
    await expect(layer(page).locator('[data-slot="dialog-target"]')).toHaveText(/laptop\s*·\s*personal token/)
    await expect(layer(page).getByText('Anything that uses it gets a 401 on its next request.')).toBeVisible()
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()

    // Cancel changes nothing.
    await layer(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(layer(page)).toHaveCount(0)
    expect(api.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0)
    await expect(page.getByRole('button', { name: 'Actions for laptop' })).toBeFocused()

    await page.getByRole('button', { name: 'Actions for laptop' }).click()
    await page.getByRole('menuitem', { name: 'Revoke token…' }).click()
    await confirm(page).click()
    await expect(toast(page, 'Token revoked.')).toBeVisible()
    await expect(layer(page)).toHaveCount(0)
    expect(api.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/v1/dash/tokens/tok-laptop'])
    await expect(page.getByRole('button', { name: 'Actions for laptop' })).toHaveCount(0)
    await expect(seen(page.getByRole('region', { name: 'Personal tokens' }).getByText('work-mac'))).toBeVisible()
  })

  test('an owner revokes a service token, named as svc: and its label', async ({ page }) => {
    const api = await mockTokens(page)
    await go(page)
    await page.getByRole('button', { name: 'Actions for svc:github-actions' }).click()
    await page.getByRole('menuitem', { name: 'Revoke token…' }).click()
    await expect(layer(page).locator('[data-slot="dialog-target"]')).toHaveText(
      /svc:github-actions\s*·\s*service token/,
    )
    await confirm(page).click()
    await expect(toast(page, 'Token revoked.')).toBeVisible()
    expect(api.calls.find((c) => c.method === 'DELETE')!.path).toBe('/v1/dash/tokens/tok-github')
    await expect(page.getByRole('button', { name: 'Actions for svc:github-actions' })).toHaveCount(0)
  })

  test('with no tokens, each section says so and offers its button', async ({ page }) => {
    await mockTokens(page, { personal: [], service: [] })
    await go(page)
    await expect(page.getByRole('heading', { name: 'No tokens yet' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'No service tokens yet' })).toBeVisible()
    await expect(page.locator('[data-action="create-token-empty"]')).toBeVisible()
    await expect(page.locator('[data-action="create-service-token-empty"]')).toBeVisible()
    // Making the first token from the empty state puts focus back on the page's own button once the empty state is gone.
    await page.locator('[data-action="create-token-empty"]').click()
    await layer(page).getByLabel('Label').fill('laptop')
    await confirm(page).click()
    await created(page)
    await finish(page)
    await expect(page.locator('[data-action="create-token-empty"]')).toHaveCount(0)
    await expect(headerAction(page, 'create-token')).toBeFocused()
  })

  test.describe('when the server says no', () => {
    test('a list that fails says so and tries again', async ({ page }) => {
      const api = await mockTokens(page)
      api.fail.list = 403
      await go(page)
      await expect(page.getByRole('heading', { name: 'Couldn’t load tokens.' })).toBeVisible()
      await expect(page.getByText('The database is busy.')).toBeVisible()
      await page.getByRole('button', { name: 'Try again' }).click()
      await expect(seen(page.getByText('laptop'))).toBeVisible()
    })

    test('a create that fails keeps the form, says why, and can be sent again', async ({ page }) => {
      const api = await mockTokens(page)
      await go(page)
      api.fail.create = 503
      await headerAction(page, 'create-token').click()
      await layer(page).getByLabel('Label').fill('laptop')
      await confirm(page).click()
      await expect(layer(page).getByRole('alert')).toContainText('Couldn’t create the token. The database is busy.')
      await expect(layer(page).getByLabel('Label')).toHaveValue('laptop')
      await expect(layer(page).getByLabel('Token')).toHaveCount(0)
      await expect(confirm(page)).toContainText('Try again')
      await confirm(page).click()
      await expect(layer(page).getByRole('heading', { name: 'Token created' })).toBeVisible()
      expect(api.calls.filter((c) => c.method === 'POST')).toHaveLength(2)
    })

    test('a revoke that fails keeps the row and can be sent again', async ({ page }) => {
      const api = await mockTokens(page)
      await go(page)
      api.fail.revoke = 503
      await page.getByRole('button', { name: 'Actions for work-mac' }).click()
      await page.getByRole('menuitem', { name: 'Revoke token…' }).click()
      await confirm(page).click()
      await expect(layer(page).getByRole('alert')).toContainText('Couldn’t revoke the token. The database is busy.')
      await expect(confirm(page)).toContainText('Try again')
      await confirm(page).click()
      await expect(toast(page, 'Token revoked.')).toBeVisible()
      await expect(page.getByRole('button', { name: 'Actions for work-mac' })).toHaveCount(0)
    })

    test('a token that is already gone says so and leaves the list', async ({ page }) => {
      const api = await mockTokens(page)
      await go(page)
      api.fail.revoke404 = true
      await page.getByRole('button', { name: 'Actions for work-mac' }).click()
      await page.getByRole('menuitem', { name: 'Revoke token…' }).click()
      await confirm(page).click()
      await expect(toast(page, 'That token was already revoked.')).toBeVisible()
      await expect(page.getByRole('button', { name: 'Actions for work-mac' })).toHaveCount(0)
    })
  })

  test('offline, the create buttons and Revoke are off', async ({ page, context }) => {
    await mockTokens(page)
    await go(page)
    await context.setOffline(true)
    await expect(page.getByRole('status').filter({ hasText: 'You’re offline' })).toBeVisible()
    await expect(headerAction(page, 'create-token')).toHaveAttribute('aria-disabled', 'true')
    await expect(headerAction(page, 'create-service-token')).toHaveAttribute('aria-disabled', 'true')
    await page.getByRole('button', { name: 'Actions for laptop' }).click()
    await expect(page.getByRole('menuitem', { name: 'Revoke token…' })).toHaveAttribute('aria-disabled', 'true')
    await context.setOffline(false)
  })
})

test.describe('against the real server', () => {
  test.beforeEach(() => resetDb('DELETE FROM tokens;'))
  test.afterAll(() => resetDb('DELETE FROM tokens;'))

  const headers = { 'x-torq': '1', 'x-torq-now': NOW, origin: ORIGIN, 'content-type': 'application/json' }

  test('a member makes a personal token, sees only theirs, and revokes it', async ({ page }) => {
    await go(page)
    await expect(page.getByRole('heading', { name: 'No tokens yet' })).toBeVisible()
    await createPersonal(page, 'laptop')
    const token = await layer(page).getByLabel('Token').inputValue()
    expect(token).toMatch(/^torq_pat_[\w-]{40,}$/)
    await finish(page)
    const personal = page.getByRole('region', { name: 'Personal tokens' })
    await expect(seen(personal.getByText('laptop'))).toBeVisible()
    await expect(seen(personal.getByText('Never').or(personal.getByText(/last used never/)))).toBeVisible()

    // The server keeps no value: a list has the row and not the token.
    const list = await (await page.request.get(`${ORIGIN}/v1/dash/tokens`, { headers })).text()
    expect(list).toContain('laptop')
    expect(list).not.toContain(token)

    // The audit log has the change, by the member, with the label.
    await page.goto(`${ORIGIN}/settings/audit`)
    await settle(page)
    await expect(seen(page.getByText('Created the token laptop')).first()).toBeVisible()

    await page.goto(`${ORIGIN}/settings/tokens`)
    await settle(page)
    await page.getByRole('button', { name: 'Actions for laptop' }).click()
    await page.getByRole('menuitem', { name: 'Revoke token…' }).click()
    await confirm(page).click()
    await expect(toast(page, 'Token revoked.')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'No tokens yet' })).toBeVisible()
    await page.goto(`${ORIGIN}/settings/audit`)
    await settle(page)
    await expect(seen(page.getByText('Revoked the token laptop')).first()).toBeVisible()
  })

  test('an owner’s service token works as a bearer, and stops when it is revoked', async ({ page, playwright }) => {
    await go(page)
    await headerAction(page, 'create-service-token').click()
    await layer(page)
      .getByRole('radio', { name: /Viewer/ })
      .check()
    await layer(page).getByLabel('Label').fill('dashboard-read')
    await confirm(page).click()
    await expect(layer(page).getByRole('heading', { name: 'Token created' })).toBeVisible()
    const token = await layer(page).getByLabel('Token').inputValue()
    expect(token).toMatch(/^torq_svc_[\w-]{40,}$/)
    await finish(page)
    const service = page.getByRole('region', { name: 'Service tokens' })
    await expect(seen(service.getByText('svc:dashboard-read'))).toBeVisible()
    await expect(seen(service.getByText('Viewer'))).toBeVisible()

    const bearer = await playwright.request.newContext({
      baseURL: ORIGIN,
      extraHTTPHeaders: { authorization: `Bearer ${token}`, 'x-torq-now': NOW },
    })
    expect((await bearer.get('/v1/dash/projects')).status()).toBe(200)

    await page.getByRole('button', { name: 'Actions for svc:dashboard-read' }).click()
    await page.getByRole('menuitem', { name: 'Revoke token…' }).click()
    await confirm(page).click()
    await expect(toast(page, 'Token revoked.')).toBeVisible()
    expect((await bearer.get('/v1/dash/projects')).status()).toBe(401)
    await bearer.dispose()
  })

  test('a viewer has personal tokens only, and the server refuses a service token', async ({ page }) => {
    await go(page, 'viewer')
    await expect(page.getByRole('heading', { name: 'Service tokens', exact: true })).toHaveCount(0)
    const refused = await page.request.post(`${ORIGIN}/v1/dash/tokens`, {
      headers,
      data: { kind: 'svc', label: 'sneaky', role: 'releaser' },
    })
    expect(refused.status()).toBe(403)
  })
})
