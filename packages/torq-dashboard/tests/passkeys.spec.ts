import { expect, test } from '@playwright/test'
import { sql } from './fixtures/reset'
import { LINKS, ORIGIN, fixClock, layer, settle } from './screens'

/**
 * Passkeys in Chromium, with a virtual authenticator that holds discoverable credentials and verifies the user. The
 * claim spends one fixture link, makes the first owner with a passkey, and lands on Projects signed in. Then the same
 * browser signs out and signs in again with that passkey, which the sign-in card asks for without a name.
 */
test('claim this deployment with a passkey, then sign in with it', async ({ page, context }) => {
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  await fixClock(context)

  await page.goto(`${ORIGIN}/claim/${LINKS.claimToSpend}`)
  await expect(page.getByRole('heading', { name: 'Claim this deployment' })).toBeVisible()
  await page.getByLabel('Your name').fill('Alex Chen')
  await page.getByRole('button', { name: 'Create a passkey' }).click()
  await expect(page).toHaveURL(`${ORIGIN}/`)
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible()

  // The link worked once: opening it again is a dead link, or says an owner exists.
  await page.goto(`${ORIGIN}/claim/${LINKS.claimToSpend}`)
  await expect(page.getByRole('alert')).toBeVisible()

  await page.goto(`${ORIGIN}/`)
  await settle(page)
  await page.getByRole('button', { name: 'Account' }).click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/sign-in/)

  await page.getByRole('button', { name: 'Sign in with a passkey' }).click()
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible()
  await expect(page).toHaveURL(`${ORIGIN}/`)
})

/**
 * A virtual authenticator that holds discoverable credentials and verifies the user, as the claim test uses. It returns
 * a function that swaps it for a fresh one, a second device: the server lists the member's passkeys as
 * `excludeCredentials`, so the authenticator that holds the first passkey refuses to make a second for the same account.
 */
async function authenticator(
  page: import('@playwright/test').Page,
  context: import('@playwright/test').BrowserContext,
) {
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const add = async () => {
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    })
    return authenticatorId
  }
  let current = await add()
  return async function anotherDevice() {
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: current })
    current = await add()
  }
}

const toast = (page: import('@playwright/test').Page, text: string) =>
  page.locator('[data-slot="toast"]').filter({ hasText: text })

/**
 * A member with one passkey adds a second and removes the first, against the real server. Adding goes straight through,
 * because signing in counts as a passkey check. Ten minutes later the server wants a new one: the console asks for the
 * passkey again (the virtual authenticator answers), and the removal goes through. The last passkey can't be removed.
 */
test('add and remove a passkey, with the passkey check', async ({ page, context }) => {
  const anotherDevice = await authenticator(page, context)
  await fixClock(context)
  // A fresh authenticator holds no passkey of the claim test's owner, so this member joins through the fixture's invite.
  await page.goto(`${ORIGIN}/invite/${LINKS.inviteToSpend}`)
  await page.getByLabel('Your name').fill('Jo Park')
  await page.getByRole('button', { name: 'Create a passkey' }).click()
  await expect(page).toHaveURL(`${ORIGIN}/`)
  await expect(toast(page, 'Joined as a releaser.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Account' })).toBeVisible()

  await page.goto(`${ORIGIN}/settings/passkeys`)
  await settle(page)
  await expect(page.locator('[data-passkey]')).toHaveCount(1)
  await expect(page.locator('[data-passkey] [data-action="remove-passkey"]')).toHaveAttribute('aria-disabled', 'true')

  // The second passkey comes from another device; the passkey check after it uses that one.
  await anotherDevice()
  await page.locator('[data-action="add-passkey"]:visible').click()
  await expect(toast(page, 'Passkey added.')).toBeVisible()
  await expect(page.locator('[data-passkey]')).toHaveCount(2)

  // Ten minutes on, the passkey check is stale.
  await context.setExtraHTTPHeaders({ 'x-torq-now': '2026-12-05T12:10:00.000Z' })
  await page.locator('[data-passkey] [data-action="remove-passkey"]').first().click()
  await layer(page).locator('[data-slot="confirm"]').click()
  await expect(toast(page, 'Passkey removed.')).toBeVisible()
  await expect(page.locator('[data-passkey]')).toHaveCount(1)

  // The invite was spent: the same link is now a dead one, with the sentence an expired one has. Signed in, the page
  // would say who you are instead, so the session goes first.
  await context.clearCookies()
  await page.goto(`${ORIGIN}/invite/${LINKS.inviteToSpend}`)
  await expect(page.getByText('This invite has expired or was already used. Ask an owner for a new one.')).toBeVisible()
})

test.afterAll(() => {
  // Jo Park joined through the fixture's invite: put the members back as the fixture made them.
  sql(`DELETE FROM members WHERE user_id IN (SELECT id FROM users WHERE name = 'Jo Park');
       DELETE FROM users WHERE name = 'Jo Park';
       UPDATE invites SET used_at = NULL, used_by = NULL WHERE id = 'inv-screens-spend';`)
})

test('a cancelled passkey prompt says so and leaves the card usable', async ({ page, context }) => {
  // A cancelled prompt rejects with NotAllowedError. With no authenticator, Chromium waits for the request's timeout
  // instead, so the rejection is made directly.
  await context.addInitScript(() => {
    navigator.credentials.get = () =>
      Promise.reject(new DOMException('The operation was cancelled.', 'NotAllowedError'))
  })
  await fixClock(context)
  await page.goto(`${ORIGIN}/sign-in`)
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in with a passkey' })).toBeEnabled()
})
