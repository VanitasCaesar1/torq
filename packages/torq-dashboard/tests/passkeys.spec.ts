import { expect, test } from '@playwright/test'
import { LINKS, ORIGIN, fixClock, settle } from './screens'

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
