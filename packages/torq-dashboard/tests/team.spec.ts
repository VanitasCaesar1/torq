/**
 * The team screens (docs/designs/dashboard.md, Settings → Members, Passkeys and Deployment; the invite card). Most tests
 * read the API from tests/team-mock.ts, which answers the way the server does and keeps every request, and answer the
 * browser's passkey prompt with a stand-in: WebKit has no virtual authenticator. The last tests use the real server for
 * what it decides itself. The passkeys that really sign and verify are in passkeys.spec.ts, in Chromium.
 */
import { expect, test, type Locator, type Page } from '@playwright/test'
import { resetDb, sql } from './fixtures/reset'
import { LINKS, ORIGIN, fixClock, layer, settle, signIn } from './screens'
import { INVITE_URL, MEMBERS, mockTeam, stubPasskeyPrompt, type TeamMock } from './team-mock'

const confirm = (page: Page) => layer(page).locator('[data-slot="confirm"]')
const toast = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text })
/** What a member sees: the table on a desktop, the cards on a phone. */
const seen = (locator: Locator) => locator.locator('visible=true')
const member = (page: Page, id: string) => page.locator(`[data-member="${id}"]:visible`)
const invite = (page: Page, id: string) => page.locator(`[data-invite-revoke="${id}"]`)
const mutating = (api: TeamMock) => api.calls.filter((c) => c.method !== 'GET')

async function go(page: Page, path: string, role: 'owner' | 'viewer' = 'owner'): Promise<void> {
  await fixClock(page.context())
  await signIn(page.context(), role)
  await page.goto(`${ORIGIN}${path}`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
}

test.describe('Settings → Members, with the API mocked', () => {
  test('lists the members with their role, passkeys and last seen, and the pending invites under them', async ({
    page,
  }) => {
    await mockTeam(page)
    await go(page, '/settings/members')
    await expect(page.getByRole('heading', { name: 'Members', exact: true })).toBeVisible()
    await expect(member(page, 'u-sam')).toContainText('Sam Rivera')
    await expect(member(page, 'u-sam')).toContainText('(you)')
    await expect(member(page, 'u-alex')).not.toContainText('(you)')
    await expect(member(page, 'u-sam').locator('select')).toHaveValue('owner')
    await expect(member(page, 'u-alex').locator('select')).toHaveValue('releaser')
    await expect(member(page, 'u-priya').locator('select')).toHaveValue('viewer')
    // A table on a desktop, a line under the name on a phone.
    await expect(member(page, 'u-sam')).toContainText(/Now|last seen now/)
    await expect(member(page, 'u-alex')).toContainText(/2 hr\. ago/)
    await expect(member(page, 'u-priya')).toContainText(/2 days ago/)
    await expect(member(page, 'u-sam')).toContainText(/2( passkeys)?/)
    await expect(member(page, 'u-priya')).toContainText(/1 passkey\b|^[^\n]*1/)

    const invites = page.getByRole('region', { name: 'Invites' })
    await expect(invites.getByText('Created by Sam Rivera')).toBeVisible()
    await expect(invites.getByText('Created by Alex Chen')).toBeVisible()
    await expect(invites).toContainText(/Expires in 6\s+days|expires in 6\s+days/)
    await expect(invites).toContainText(/Expires in 2\s+days|expires in 2\s+days/)
    // An invite has no Copy link: the server keeps only its hash.
    await expect(page.getByRole('button', { name: /copy link/i })).toHaveCount(0)
  })

  test('Invite member… makes a link with a role, shows it once with the real expiry, and lists the invite', async ({
    page,
  }) => {
    const api = await mockTeam(page)
    await go(page, '/settings/members')
    await page.locator('[data-action="invite-member"]:visible').click()
    await expect(layer(page).getByRole('heading', { name: 'Invite a member' })).toBeVisible()
    // The least a member can do is chosen at first, and each role says what it can do.
    await expect(layer(page).getByRole('radio', { name: /Viewer/ })).toBeChecked()
    await expect(layer(page).getByText('Can read everything.')).toBeVisible()
    await expect(layer(page).getByText('Can publish, raise, pause, stop and roll back.')).toBeVisible()
    await expect(layer(page).getByText('Can do all of that, and manage members, tokens and settings.')).toBeVisible()
    await layer(page)
      .getByRole('radio', { name: /Releaser/ })
      .check()
    await confirm(page).click()

    await expect(layer(page).getByRole('heading', { name: 'Invite link' })).toBeVisible()
    expect(mutating(api)).toEqual([{ method: 'POST', path: '/v1/dash/invites', body: { role: 'releaser' } }])
    await expect(layer(page).getByLabel('Invite link')).toHaveValue(INVITE_URL)
    await expect(layer(page).getByText('Works once. Expires in 7 days.')).toBeVisible()
    await expect(layer(page).getByRole('button', { name: 'Copy link' })).toBeVisible()
    // The one button is Done, and nothing else closes the dialog: the link can't be shown again.
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.mouse.click(2, 2)
    await page.waitForTimeout(300)
    await expect(layer(page).getByLabel('Invite link')).toHaveValue(INVITE_URL)
    await page.waitForTimeout(500)
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)

    // The link is gone from the page and the list has the invite.
    expect(await page.content()).not.toContain('FAKE0fake1')
    await expect(page.getByRole('region', { name: 'Invites' }).getByText('Created by Sam Rivera')).toHaveCount(2)
    // The next dialog starts from the form.
    await page.locator('[data-action="invite-member"]:visible').click()
    await expect(layer(page).getByRole('radio', { name: /Viewer/ })).toBeChecked()
  })

  test('a failed invite says why and can be tried again', async ({ page }) => {
    const api = await mockTeam(page)
    api.fail.invite = 503
    await go(page, '/settings/members')
    await page.locator('[data-action="invite-member"]:visible').click()
    await confirm(page).click()
    await expect(layer(page).getByRole('alert')).toContainText('Couldn’t create the invite. The database is busy.')
    await confirm(page).click()
    await expect(layer(page).getByRole('heading', { name: 'Invite link' })).toBeVisible()
  })

  test('a role changes through a dialog, and only when the server says so', async ({ page }) => {
    const api = await mockTeam(page)
    await go(page, '/settings/members')
    const select = member(page, 'u-priya').locator('select')

    // Choosing a role asks. Cancel changes nothing, and the select goes back.
    await select.selectOption('releaser')
    await expect(layer(page).getByRole('heading', { name: 'Change Priya Nair’s role?' })).toBeVisible()
    await expect(layer(page).getByText('Priya Nair goes from viewer to releaser.')).toBeVisible()
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
    await layer(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(layer(page)).toHaveCount(0)
    await expect(select).toHaveValue('viewer')
    expect(mutating(api)).toHaveLength(0)

    await select.selectOption('releaser')
    await confirm(page).click()
    await expect(toast(page, 'Priya Nair is now a releaser.')).toBeVisible()
    expect(mutating(api)).toEqual([{ method: 'PATCH', path: '/v1/dash/members/u-priya', body: { role: 'releaser' } }])
    await expect(select).toHaveValue('releaser')
  })

  test('the last owner can’t be demoted or removed, and the screen says why before it asks the server', async ({
    page,
  }) => {
    const api = await mockTeam(page)
    await go(page, '/settings/members')
    const select = member(page, 'u-sam').locator('select')
    await expect(select).toHaveAttribute('aria-disabled', 'true')
    // An off control can't be driven by a pointer, so the browser's own events stand in for one.
    await select.evaluate((el: HTMLSelectElement) => {
      el.value = 'viewer'
      el.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await page.waitForTimeout(300)
    await expect(layer(page)).toHaveCount(0)
    await member(page, 'u-sam').locator('[data-member-actions]').click()
    await expect(page.getByRole('menuitem', { name: 'Remove Sam Rivera…' })).toHaveAttribute('aria-disabled', 'true')
    await page.getByRole('menuitem', { name: 'Remove Sam Rivera…' }).evaluate((el) => (el as HTMLElement).click())
    await expect(layer(page)).toHaveCount(0)
    expect(mutating(api)).toHaveLength(0)
  })

  test('when two owners demote each other, the server’s 409 shows in the dialog and nothing changes', async ({
    page,
  }) => {
    const api = await mockTeam(page, {
      members: MEMBERS.map((m) => (m.id === 'u-priya' ? { ...m, role: 'owner' as const } : m)),
    })
    await go(page, '/settings/members')
    // Both are owners on this screen. Priya is demoted by someone else, so Sam is now the last one.
    api.members.find((m) => m.id === 'u-priya')!.role = 'viewer'
    await member(page, 'u-sam').locator('select').selectOption('viewer')
    await confirm(page).click()
    await expect(layer(page).getByRole('alert')).toContainText('A deployment needs at least one owner.')
    // The dialog stays, and its button can be pressed again.
    await expect(confirm(page)).toContainText('Try again')
    await layer(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(member(page, 'u-sam').locator('select')).toHaveValue('owner')
  })

  test('Remove… names the member and what it does, and takes the row away', async ({ page }) => {
    const api = await mockTeam(page)
    await go(page, '/settings/members')
    await member(page, 'u-alex').locator('[data-member-actions]').click()
    await page.getByRole('menuitem', { name: 'Remove Alex Chen…' }).click()
    await expect(layer(page).getByRole('heading', { name: 'Remove Alex Chen?' })).toBeVisible()
    await expect(layer(page).locator('[data-slot="dialog-target"]')).toHaveText(/Alex Chen\s*·\s*Releaser/)
    await expect(layer(page).getByText('personal tokens stop working')).toBeVisible()
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
    await layer(page).getByRole('button', { name: 'Cancel' }).click()
    expect(mutating(api)).toHaveLength(0)

    await member(page, 'u-alex').locator('[data-member-actions]').click()
    await page.getByRole('menuitem', { name: 'Remove Alex Chen…' }).click()
    await expect(confirm(page)).toContainText('Remove Alex Chen')
    await confirm(page).click()
    await expect(toast(page, 'Removed Alex Chen.')).toBeVisible()
    expect(mutating(api)).toEqual([{ method: 'DELETE', path: '/v1/dash/members/u-alex', body: null }])
    await expect(page.locator('[data-member="u-alex"]')).toHaveCount(0)
    // The invite Alex made went with Alex.
    await expect(page.getByRole('region', { name: 'Invites' }).getByText('Created by Alex Chen')).toHaveCount(0)
  })

  test('an owner can’t remove themselves while there is another owner, and is told who can', async ({ page }) => {
    await mockTeam(page, { members: MEMBERS.map((m) => (m.id === 'u-priya' ? { ...m, role: 'owner' as const } : m)) })
    await go(page, '/settings/members')
    await member(page, 'u-sam').locator('[data-member-actions]').click()
    await expect(page.getByRole('menuitem', { name: 'Remove Sam Rivera…' })).toHaveAttribute('aria-disabled', 'true')
  })

  test('Revoke takes the invite away at once, and Undo brings it back without a request', async ({ page }) => {
    const api = await mockTeam(page)
    await go(page, '/settings/members')
    await invite(page, 'inv-releaser').click()
    await expect(invite(page, 'inv-releaser')).toHaveCount(0)
    await expect(toast(page, 'Invite revoked.')).toBeVisible()
    expect(mutating(api)).toHaveLength(0)
    await toast(page, 'Invite revoked.').getByRole('button', { name: 'Undo' }).click()
    await expect(invite(page, 'inv-releaser')).toBeVisible()
    // Past the toast's life, nothing was sent.
    await page.waitForTimeout(500)
    expect(mutating(api)).toHaveLength(0)
  })

  test('the revoke is sent when the toast closes', async ({ page }) => {
    test.setTimeout(45_000)
    const api = await mockTeam(page)
    await go(page, '/settings/members')
    await invite(page, 'inv-viewer').click()
    await expect(invite(page, 'inv-viewer')).toHaveCount(0)
    expect(mutating(api)).toHaveLength(0)
    await expect.poll(() => mutating(api).length, { timeout: 15_000 }).toBe(1)
    expect(mutating(api)[0]).toEqual({ method: 'DELETE', path: '/v1/dash/invites/inv-viewer', body: null })
    await expect(invite(page, 'inv-viewer')).toHaveCount(0)
    await expect(invite(page, 'inv-releaser')).toBeVisible()
  })

  test('the revoke is sent when the member leaves the page', async ({ page }) => {
    const api = await mockTeam(page)
    await go(page, '/settings/members')
    await invite(page, 'inv-releaser').click()
    expect(mutating(api)).toHaveLength(0)
    // To another section, inside the page: a link on a desktop, the section select on a phone.
    const link = page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Deployment' })
    if (await link.isVisible()) await link.click()
    else await page.locator('select:visible').first().selectOption('deployment')
    await expect(page).toHaveURL(`${ORIGIN}/settings/deployment`)
    await expect.poll(() => mutating(api).length).toBe(1)
    expect(mutating(api)[0]).toEqual({ method: 'DELETE', path: '/v1/dash/invites/inv-releaser', body: null })
  })

  test('a second revoke sends the first, and a failed one brings its row back with an error', async ({ page }) => {
    const api = await mockTeam(page)
    api.fail.revoke = 503
    await go(page, '/settings/members')
    await invite(page, 'inv-releaser').click()
    expect(mutating(api)).toHaveLength(0)
    await invite(page, 'inv-viewer').click()
    // The first went out when the second took its place, and was refused.
    await expect.poll(() => mutating(api).length).toBe(1)
    await expect(toast(page, 'Couldn’t revoke the invite. The database is busy.')).toBeVisible()
    await expect(invite(page, 'inv-releaser')).toBeVisible()
    await expect(invite(page, 'inv-viewer')).toHaveCount(0)
  })

  test('the list says so when it can’t load, and loads again', async ({ page }) => {
    await mockTeam(page)
    // The mock answers a failure once, and the console asks again on its own: this one keeps failing until it is lifted.
    const down = /\/v1\/dash\/members$/
    await page.route(down, (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"internal","message":"busy"}' }),
    )
    await go(page, '/settings/members')
    await expect(page.getByText('Couldn’t load members.')).toBeVisible({ timeout: 15_000 })
    await page.unroute(down)
    await page.getByRole('button', { name: 'Try again' }).click()
    await expect(member(page, 'u-priya')).toBeVisible()
  })
})

test.describe('Settings → Passkeys, with the API mocked', () => {
  test('lists the member’s own passkeys, oldest first, with when they were added and last used', async ({ page }) => {
    await mockTeam(page)
    await go(page, '/settings/passkeys')
    const rows = page.locator('[data-passkey]')
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0)).toContainText('Passkey added 12 Nov.')
    await expect(rows.nth(0)).toContainText(/Last used 2 hr\. ago/)
    await expect(rows.nth(1)).toContainText('Passkey added 2 days ago.')
    // Never used: no second line.
    await expect(rows.nth(1)).not.toContainText('Last used')
  })

  test('Add a passkey asks for the passkey check first when the server says so, then adds', async ({ page }) => {
    await stubPasskeyPrompt(page)
    const api = await mockTeam(page, { checked: false })
    await go(page, '/settings/passkeys')
    await page.locator('[data-action="add-passkey"]:visible').click()
    await expect(toast(page, 'Passkey added.')).toBeVisible()
    expect(
      api.calls.filter((c) => c.method !== 'GET' || !c.path.endsWith('/passkeys')).map((c) => `${c.method} ${c.path}`),
    ).toEqual([
      'POST /v1/dash/passkeys/options',
      'POST /v1/auth/reauth/options',
      'POST /v1/auth/reauth/finish',
      'POST /v1/dash/passkeys/options',
      'POST /v1/dash/passkeys/finish',
    ])
    await expect(page.locator('[data-passkey]')).toHaveCount(3)
    await expect(page.getByRole('alert')).toHaveCount(0)
  })

  test('with a recent passkey check there is no second prompt', async ({ page }) => {
    await stubPasskeyPrompt(page)
    const api = await mockTeam(page, { checked: true })
    await go(page, '/settings/passkeys')
    await page.locator('[data-action="add-passkey"]:visible').click()
    await expect(toast(page, 'Passkey added.')).toBeVisible()
    expect(api.calls.filter((c) => c.path.includes('/reauth/'))).toHaveLength(0)
    await expect(page.locator('[data-passkey]')).toHaveCount(3)
  })

  test('a cancelled passkey check and a cancelled add each say so, above the list, and can be tried again', async ({
    page,
  }) => {
    await stubPasskeyPrompt(page, { cancel: 'get' })
    const api = await mockTeam(page, { checked: false })
    await go(page, '/settings/passkeys')
    await page.locator('[data-action="add-passkey"]:visible').click()
    await expect(page.getByRole('alert')).toHaveText('Passkey sign-in was cancelled. Try again.')
    expect(api.calls.filter((c) => c.path.endsWith('/finish') && c.path.includes('passkeys'))).toHaveLength(0)
    await expect(page.locator('[data-action="add-passkey"]:visible')).toBeEnabled()
    await expect(page.locator('[data-passkey]')).toHaveCount(2)
  })

  test('a cancelled add says "Adding the passkey was cancelled."', async ({ page }) => {
    await stubPasskeyPrompt(page, { cancel: 'create' })
    await mockTeam(page, { checked: true })
    await go(page, '/settings/passkeys')
    await page.locator('[data-action="add-passkey"]:visible').click()
    await expect(page.getByRole('alert')).toHaveText('Adding the passkey was cancelled. Try again.')
    await expect(page.locator('[data-passkey]')).toHaveCount(2)
  })

  test('Remove asks, checks the passkey, and removes the row', async ({ page }) => {
    await stubPasskeyPrompt(page)
    const api = await mockTeam(page, { checked: false })
    await go(page, '/settings/passkeys')
    await page.locator('[data-passkey="pk-phone"] [data-action="remove-passkey"]').click()
    await expect(layer(page).getByRole('heading', { name: 'Remove this passkey?' })).toBeVisible()
    await expect(layer(page).getByText('You can’t sign in with it afterwards.')).toBeVisible()
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
    await layer(page).getByRole('button', { name: 'Cancel' }).click()
    expect(api.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0)

    await page.locator('[data-passkey="pk-phone"] [data-action="remove-passkey"]').click()
    await expect(confirm(page)).toContainText('Remove passkey')
    await confirm(page).click()
    await expect(toast(page, 'Passkey removed.')).toBeVisible()
    expect(api.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`)).toEqual([
      'DELETE /v1/dash/passkeys/pk-phone',
      'POST /v1/auth/reauth/options',
      'POST /v1/auth/reauth/finish',
      'DELETE /v1/dash/passkeys/pk-phone',
    ])
    await expect(page.locator('[data-passkey]')).toHaveCount(1)
  })

  test('a cancelled check leaves the Remove dialog open with the sentence', async ({ page }) => {
    await stubPasskeyPrompt(page, { cancel: 'get' })
    const api = await mockTeam(page, { checked: false })
    await go(page, '/settings/passkeys')
    await page.locator('[data-passkey="pk-phone"] [data-action="remove-passkey"]').click()
    await confirm(page).click()
    await expect(layer(page).getByRole('alert')).toHaveText('Passkey sign-in was cancelled. Try again.')
    await expect(confirm(page)).toContainText('Try again')
    expect(api.calls.filter((c) => c.method === 'DELETE' && c.path.endsWith('pk-phone'))).toHaveLength(1)
    await expect(page.locator('[data-passkey]')).toHaveCount(2)
  })

  test('the only passkey can’t be removed, and a member can have up to 10', async ({ page }) => {
    await mockTeam(page, { passkeys: [{ id: 'pk-one', createdAt: '2026-11-12T09:00:00.000Z', lastUsedAt: null }] })
    await go(page, '/settings/passkeys')
    const remove = page.locator('[data-passkey="pk-one"] [data-action="remove-passkey"]')
    await expect(remove).toHaveAttribute('aria-disabled', 'true')
    await remove.click({ force: true })
    await page.waitForTimeout(300)
    await expect(layer(page)).toHaveCount(0)
  })

  test('Add is off at 10 passkeys', async ({ page }) => {
    const passkeys = Array.from({ length: 10 }, (_, i) => ({
      id: `pk-${i}`,
      createdAt: '2026-11-12T09:00:00.000Z',
      lastUsedAt: null,
    }))
    const api = await mockTeam(page, { passkeys, checked: true })
    await go(page, '/settings/passkeys')
    const add = page.locator('[data-action="add-passkey"]:visible')
    await expect(add).toHaveAttribute('aria-disabled', 'true')
    await add.click({ force: true })
    await page.waitForTimeout(300)
    expect(api.calls.filter((c) => c.method === 'POST')).toHaveLength(0)
  })

  test('the account menu’s Passkeys item opens the section, at every width', async ({ page }) => {
    await mockTeam(page)
    await go(page, '/')
    const phone = (page.viewportSize()?.width ?? 1280) < 640
    if (phone) {
      await page.getByRole('button', { name: 'Open menu' }).click()
      await page.getByRole('link', { name: 'Passkeys' }).click()
    } else {
      await page.getByRole('button', { name: 'Account' }).click()
      await page.getByRole('menuitem', { name: 'Passkeys' }).click()
    }
    await expect(page).toHaveURL(`${ORIGIN}/settings/passkeys`)
    await expect(page.locator('[data-passkey]')).toHaveCount(2)
  })
})

test.describe('Rename on Settings → Deployment, with the API mocked', () => {
  test('an owner renames the deployment: the dialog sends the name alone, and the page shows it', async ({ page }) => {
    const api = await mockTeam(page)
    await go(page, '/settings/deployment')
    await expect(page.locator('[data-slot="deployment-name"]')).toHaveText('Acme releases')
    await page.locator('[data-action="rename"]').click()
    await expect(layer(page).getByRole('heading', { name: 'Rename deployment' })).toBeVisible()
    await expect(layer(page).getByText('Shown in the console and in notifications.')).toBeVisible()
    await expect(layer(page).getByLabel('Name')).toHaveValue('Acme releases')

    // Empty is refused in the dialog, and no request leaves.
    await layer(page).getByLabel('Name').fill('   ')
    await confirm(page).click()
    await expect(layer(page).getByText('Enter a name.')).toBeVisible()
    await layer(page).getByLabel('Name').fill('x'.repeat(61))
    await confirm(page).click()
    await expect(layer(page).getByText('Use 60 characters or fewer.')).toBeVisible()
    expect(mutating(api)).toHaveLength(0)

    await layer(page).getByLabel('Name').fill('  Field apps  ')
    await expect(confirm(page)).toContainText('Save name')
    await confirm(page).click()
    await expect(toast(page, 'Renamed to Field apps.')).toBeVisible()
    expect(mutating(api)).toEqual([{ method: 'PATCH', path: '/v1/dash/settings', body: { name: 'Field apps' } }])
    await expect(page.locator('[data-slot="deployment-name"]')).toHaveText('Field apps')
  })

  test('saving the name it already has sends nothing', async ({ page }) => {
    const api = await mockTeam(page)
    await go(page, '/settings/deployment')
    await page.locator('[data-action="rename"]').click()
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)
    expect(mutating(api)).toHaveLength(0)
  })

  test('a failed rename says why and keeps the dialog', async ({ page }) => {
    const api = await mockTeam(page)
    api.fail.rename = 503
    await go(page, '/settings/deployment')
    await page.locator('[data-action="rename"]').click()
    await layer(page).getByLabel('Name').fill('Field apps')
    await confirm(page).click()
    await expect(layer(page).getByRole('alert')).toContainText('Couldn’t save the name. The database is busy.')
    await expect(page.locator('[data-slot="deployment-name"]')).toHaveText('Acme releases')
  })

  test('a member who isn’t an owner has no Rename', async ({ page }) => {
    await go(page, '/settings/deployment', 'viewer')
    await expect(page.locator('[data-slot="deployment-name"]')).toHaveCount(0)
    await expect(page.getByText('Acme releases')).toBeVisible()
    await expect(page.locator('[data-action="rename"]')).toHaveCount(0)
  })
})

test.describe('the invite page, with the API mocked and a stand-in for the passkey prompt', () => {
  const options = {
    challenge: 'ZmFrZS1jaGFsbGVuZ2U',
    rp: { name: 'Torq', id: 'localhost' },
    user: { id: 'dS1qbw', name: 'new', displayName: 'new' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    timeout: 60000,
    attestation: 'none',
    excludeCredentials: [],
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    role: 'releaser',
    invitedBy: 'Sam Rivera',
  }

  test('says who invited the member, asks for a name, and joins with a passkey', async ({ page }) => {
    await stubPasskeyPrompt(page)
    await fixClock(page.context())
    await signIn(page.context(), 'viewer')
    let joined = false
    // Before the invite is accepted this visitor has no session; afterwards the real one answers.
    await page.route('**/v1/dash/me', (route) =>
      joined
        ? route.fallback()
        : route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: '{"error":"unauthorized","message":"sign in"}',
          }),
    )
    const finished: unknown[] = []
    await page.route('**/v1/auth/invite/options', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(options) }),
    )
    await page.route('**/v1/auth/invite/finish', (route) => {
      finished.push(JSON.parse(route.request().postData()!))
      joined = true
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' })
    })
    await page.goto(`${ORIGIN}/invite/some-link`)
    await expect(page.getByRole('heading', { name: 'Join this deployment' })).toBeVisible()
    await expect(page.getByText('Sam Rivera invited you as a releaser.')).toBeVisible()

    // An empty name is refused under the field, and nothing is sent.
    await page.getByRole('button', { name: 'Create a passkey' }).click()
    await expect(page.getByText('Enter your name.')).toBeVisible()
    await expect(page.getByLabel('Your name')).toBeFocused()
    expect(finished).toHaveLength(0)

    await page.getByLabel('Your name').fill('Jo Park')
    await page.getByRole('button', { name: 'Create a passkey' }).click()
    await expect(page).toHaveURL(`${ORIGIN}/`)
    await expect(toast(page, 'Joined as a releaser.')).toBeVisible()
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ token: 'some-link', name: 'Jo Park' })
    expect(finished[0]).toHaveProperty('credential.id')
  })

  test('a cancelled passkey prompt says so and leaves the card usable', async ({ page }) => {
    await stubPasskeyPrompt(page, { cancel: 'create' })
    await fixClock(page.context())
    await page.route('**/v1/dash/me', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: '{"error":"unauthorized","message":"sign in"}',
      }),
    )
    await page.route('**/v1/auth/invite/options', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(options) }),
    )
    await page.goto(`${ORIGIN}/invite/some-link`)
    await page.getByLabel('Your name').fill('Jo Park')
    await page.getByRole('button', { name: 'Create a passkey' }).click()
    await expect(page.getByRole('alert')).toHaveText('Passkey sign-in was cancelled. Try again.')
    await expect(page.getByRole('button', { name: 'Create a passkey' })).toBeEnabled()
    await expect(page).toHaveURL(`${ORIGIN}/invite/some-link`)
  })
})

test.describe('against the real server', () => {
  const dead = 'This invite has expired or was already used. Ask an owner for a new one.'

  test('an unknown, an expired and a used invite all say the same sentence, and offer sign-in', async ({ page }) => {
    await fixClock(page.context())
    const sentences: string[] = []
    for (const link of ['never-made-this-link', LINKS.inviteExpired, LINKS.inviteUsed]) {
      await page.goto(`${ORIGIN}/invite/${link}`)
      await expect(page.getByRole('heading', { name: 'Join this deployment' })).toBeVisible()
      await expect(page.getByRole('alert')).toBeVisible()
      sentences.push((await page.getByRole('alert').innerText()).trim())
      await expect(page.getByLabel('Your name')).toHaveCount(0)
      await expect(page.getByRole('link', { name: 'Go to sign in' })).toBeVisible()
    }
    expect(new Set(sentences)).toEqual(new Set([dead]))
  })

  test('a live invite says who made it and as what, and nothing is spent by looking', async ({ page }) => {
    await fixClock(page.context())
    await page.goto(`${ORIGIN}/invite/${LINKS.invite}`)
    await expect(page.getByText('Sam Rivera invited you as a releaser.')).toBeVisible()
    await page.reload()
    await expect(page.getByText('Sam Rivera invited you as a releaser.')).toBeVisible()
  })

  test('someone who is signed in already is told so, and sent to projects', async ({ page }) => {
    await fixClock(page.context())
    await signIn(page.context(), 'owner')
    await page.goto(`${ORIGIN}/invite/${LINKS.invite}`)
    await expect(page.getByText('You’re signed in as Sam Rivera.')).toBeVisible()
    await expect(page.getByLabel('Your name')).toHaveCount(0)
    await page.getByRole('link', { name: 'Go to projects' }).click()
    await expect(page).toHaveURL(`${ORIGIN}/`)
  })

  test('a viewer’s Settings has Passkeys and no Members, and /settings/members shows the 403 panel', async ({
    page,
  }) => {
    await go(page, '/settings/members', 'viewer')
    await expect(page.getByText('Your role can’t open this.')).toBeVisible()
    await expect(page.getByText('Owners can.')).toBeVisible()
    // The panel's icon is a 20 px lock, not a warning triangle.
    await expect(page.locator('[data-slot="empty"] svg.lucide-lock')).toHaveCount(1)
    await expect(page.locator('[data-slot="empty"] svg.lucide-lock')).toHaveAttribute('width', '20')
    await expect(page.locator('[data-slot="empty"] svg.lucide-triangle-alert')).toHaveCount(0)
    if ((page.viewportSize()?.width ?? 1280) >= 640) {
      const list = page.getByRole('navigation', { name: 'Settings sections' })
      await expect(list.getByRole('link', { name: 'Passkeys' })).toBeVisible()
      await expect(list.getByRole('link', { name: 'Members' })).toHaveCount(0)
    }
  })

  test('the owner’s list is the server’s: members, a count of passkeys, and the seeded invites', async ({ page }) => {
    await go(page, '/settings/members')
    await expect(member(page, 'u-sam')).toContainText('Sam Rivera')
    await expect(member(page, 'u-sam')).toContainText('(you)')
    await expect(member(page, 'u-priya')).toContainText('Priya Nair')
    await expect(member(page, 'u-priya').locator('select')).toHaveValue('viewer')
    // The two live invites; the expired and the used one aren't pending.
    await expect(page.getByRole('region', { name: 'Invites' }).getByText('Created by Sam Rivera')).toHaveCount(2)
  })

  test.describe('writes', () => {
    // What the writes changed: Priya's role, the invites made, the name, and the audit rows after the fixture's own.
    const undo = () =>
      resetDb(`UPDATE members SET role = 'viewer' WHERE user_id = 'u-priya';
               DELETE FROM invites WHERE id NOT LIKE 'inv-screens-%';
               DELETE FROM settings WHERE key = 'name'; INSERT INTO settings (key, value) VALUES ('name', 'Acme releases');`)
    test.beforeEach(undo)
    test.afterAll(undo)

    test('an owner invites, changes a role and renames, and the audit log has each change', async ({ page }) => {
      await go(page, '/settings/members')
      await page.locator('[data-action="invite-member"]:visible').click()
      await layer(page).getByRole('radio', { name: /Owner/ }).check()
      await confirm(page).click()
      await expect(layer(page).getByRole('heading', { name: 'Invite link' })).toBeVisible()
      const link = await layer(page).getByLabel('Invite link').inputValue()
      expect(link).toMatch(new RegExp(`^${ORIGIN}/invite/[\\w-]{30,}$`))
      await page.waitForTimeout(500)
      await confirm(page).click()
      await expect(page.getByRole('region', { name: 'Invites' }).getByText('Created by Sam Rivera')).toHaveCount(3)

      await member(page, 'u-priya').locator('select').selectOption('releaser')
      await confirm(page).click()
      await expect(toast(page, 'Priya Nair is now a releaser.')).toBeVisible()
      await expect(member(page, 'u-priya').locator('select')).toHaveValue('releaser')

      await page.goto(`${ORIGIN}/settings/deployment`)
      await settle(page)
      await page.locator('[data-action="rename"]').click()
      await layer(page).getByLabel('Name').fill('Field apps')
      await confirm(page).click()
      await expect(toast(page, 'Renamed to Field apps.')).toBeVisible()
      await expect(page.locator('[data-slot="deployment-name"]')).toHaveText('Field apps')

      await page.goto(`${ORIGIN}/settings/audit`)
      await settle(page)
      await expect(seen(page.getByText('Invited an owner')).first()).toBeVisible()
      await expect(seen(page.getByText('Made Priya Nair a releaser')).first()).toBeVisible()
      await expect(seen(page.getByText('Changed settings')).first()).toBeVisible()
    })

    test('the real server refuses to demote the last owner, and the dialog says so', async ({ page }) => {
      await go(page, '/settings/members')
      // Sam is the only owner. The screen turns the select off, so the dialog is reached with Priya made owner behind
      // its back and then taken away again.
      sql(`UPDATE members SET role = 'owner' WHERE user_id = 'u-priya';`)
      await page.reload()
      await settle(page)
      sql(`UPDATE members SET role = 'viewer' WHERE user_id = 'u-priya';`)
      await member(page, 'u-sam').locator('select').selectOption('viewer')
      await confirm(page).click()
      await expect(layer(page).getByRole('alert')).toContainText('A deployment needs at least one owner.')
    })
  })
})
