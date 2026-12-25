/**
 * The release actions and the audit log (docs/designs/dashboard.md, Dialogs and changes; Release actions by state;
 * Settings → Audit). They write to the fixture's database, so each test starts from `resetDb()`.
 */
import { expect, test, type Page } from '@playwright/test'
import { resetDb, sql } from './fixtures/reset'
import { IDS, NOW, ORIGIN, fixClock, layer, patchRelease, pausedRelease, settle, signIn, trigger } from './screens'

const phoneWidth = (page: Page) => (page.viewportSize()?.width ?? 1280) < 640

async function go(page: Page, path: string, role: 'owner' | 'viewer' = 'owner'): Promise<void> {
  await fixClock(page.context())
  await signIn(page.context(), role)
  await page.goto(`${ORIGIN}${path}`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
}

const headers = { 'x-torq': '1', 'x-torq-now': NOW, origin: ORIGIN, 'content-type': 'application/json' }

/** A change made behind the page's back, the way another member's browser would make it. */
async function elsewhere(page: Page, id: string, data: Record<string, unknown>): Promise<void> {
  const response = await page.request.patch(`${ORIGIN}/v1/dash/releases/${id}`, { headers, data })
  expect(response.ok()).toBe(true)
}

/** What the server holds for a release. */
async function stored(page: Page, id: string) {
  const response = await page.request.get(`${ORIGIN}/v1/dash/releases/${id}?days=7`, { headers })
  return (
    (await response.json()) as { release: { rolloutPercent: number; enabled: boolean; paused: boolean; state: string } }
  ).release
}

/** A paused release, set behind the page's back before it loads. */
async function pausedElsewhere(page: Page): Promise<void> {
  await fixClock(page.context())
  await signIn(page.context(), 'owner')
  await elsewhere(page, IDS.NEW, { paused: true })
}

const confirmButton = (page: Page) => layer(page).locator('[data-slot="confirm"]')
const toastText = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text })

// The fixture's new release has an open alert (#12), which makes Pause its primary action. These tests are about the
// states without one, and the alert's own actions are covered in inbox.spec.ts: resolve it before each test.
test.beforeEach(() => resetDb(`UPDATE items SET state = 'resolved' WHERE app_id = 'my-app' AND number = 12;`))
test.afterAll(() => resetDb())

test.describe('each action', () => {
  test('Raise: a preset, then the release is at the new percent', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'raise')
    await expect(layer(page).getByRole('heading', { name: 'Raise rollout' })).toBeVisible()
    await expect(layer(page).getByText('Current 10%')).toBeVisible()
    // The presets at or under the current value are off.
    await layer(page).getByRole('button', { name: '50%', exact: true }).click()
    await expect(layer(page).locator('[data-slot="raise-value"]')).toHaveText('50%')
    await confirmButton(page).click()
    await expect(toastText(page, 'Raised to 50%.')).toBeVisible()
    await expect(layer(page)).toHaveCount(0)
    expect((await stored(page, IDS.NEW)).rolloutPercent).toBe(50)
  })

  test('Pause, then Unpause from the toast', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'pause')
    // Pause is a dialog that starts on its confirm button, so Enter confirms.
    await expect(layer(page).getByRole('heading', { name: 'Pause rollout at 10%?' })).toBeVisible()
    await expect(confirmButton(page)).toBeFocused()
    await confirmButton(page).click()
    const toast = toastText(page, 'Paused at 10%.')
    await expect(toast).toBeVisible()
    expect((await stored(page, IDS.NEW)).paused).toBe(true)
    await toast.getByRole('button', { name: 'Unpause…' }).click()
    await expect(layer(page).getByRole('heading', { name: 'Unpause rollout at 10%?' })).toBeVisible()
    await confirmButton(page).click()
    await expect(toastText(page, 'Unpaused at 10%.')).toBeVisible()
    expect((await stored(page, IDS.NEW)).paused).toBe(false)
  })

  test('Stop, then Re-enable', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'stop')
    await expect(layer(page).getByRole('heading', { name: 'Stop release?' })).toBeVisible()
    // A small release needs no typing.
    await expect(layer(page).getByRole('textbox')).toHaveCount(0)
    await expect(confirmButton(page)).toBeEnabled()
    await confirmButton(page).click()
    await expect(toastText(page, 'Stopped.')).toBeVisible()
    expect((await stored(page, IDS.NEW)).enabled).toBe(false)

    await expect(page.locator('[data-action="enable"]:visible, [data-action="actions"]:visible').first()).toBeVisible()
    await trigger(page, 'enable')
    await expect(layer(page).getByRole('heading', { name: 'Re-enable release?' })).toBeVisible()
    await expect(layer(page).getByText('It goes live at 10%.')).toBeVisible()
    await confirmButton(page).click()
    await expect(toastText(page, 'Re-enabled at 10%.')).toBeVisible()
    expect((await stored(page, IDS.NEW)).enabled).toBe(true)
  })

  test('Roll back: stays off until a target is chosen, then stops the newest release', async ({ page }) => {
    await go(page, '/p/my-app/ios/production')
    await page.getByRole('button', { name: 'Roll back…' }).click()
    await expect(layer(page).getByRole('heading', { name: 'Roll back' })).toBeVisible()
    // Nothing is chosen, so the button is off, stays focusable and says why.
    await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')
    await confirmButton(page).evaluate((el) => (el as HTMLElement).click())
    await expect(layer(page)).toBeVisible()
    await layer(page)
      .getByRole('radio', { name: /Stop the newest release/ })
      .check()
    await expect(confirmButton(page)).not.toHaveAttribute('aria-disabled', 'true')
    await expect(confirmButton(page)).toContainText('Stop v4')
    await confirmButton(page).click()
    await expect(toastText(page, 'Stopped v4.')).toBeVisible()
    expect((await stored(page, IDS.NEW)).enabled).toBe(false)
    expect((await stored(page, IDS.PREVIOUS)).enabled).toBe(true)
  })

  test('Roll back to the store build stops every enabled release', async ({ page }) => {
    await go(page, '/p/my-app/ios/production')
    await page.getByRole('button', { name: 'Roll back…' }).click()
    await layer(page)
      .getByRole('radio', { name: /Store build/ })
      .check()
    await expect(confirmButton(page)).toContainText('Roll back to the store build')
    // Nearly every device moves, so the channel's name has to be typed.
    await layer(page).getByRole('textbox').fill('ios/production')
    await confirmButton(page).click()
    await expect(toastText(page, 'Rolled back to the store build.')).toBeVisible()
    for (const id of [IDS.NEW, IDS.PREVIOUS, IDS.OLDER]) expect((await stored(page, id)).enabled).toBe(false)
  })

  test('Roll back to a specific release makes it live', async ({ page }) => {
    await go(page, '/p/my-app/ios/production')
    await page.getByRole('button', { name: 'Roll back…' }).click()
    await layer(page)
      .getByRole('radio', { name: /A specific release/ })
      .check()
    await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')
    await layer(page).getByRole('combobox').selectOption({ value: IDS.OLDER })
    await expect(confirmButton(page)).toContainText('Roll back to v2')
    await layer(page).getByRole('textbox').fill('ios/production')
    await confirmButton(page).click()
    await expect(toastText(page, 'Rolled back to v2.')).toBeVisible()
    expect((await stored(page, IDS.NEW)).enabled).toBe(false)
    expect((await stored(page, IDS.PREVIOUS)).enabled).toBe(false)
    expect((await stored(page, IDS.OLDER)).enabled).toBe(true)
  })
})

test.describe('Release labels', () => {
  test('the channel table names each release by its label, counted per channel from the oldest', async ({ page }) => {
    await go(page, '/p/my-app/ios/production')
    // The seed publishes the stopped one first, then the older one, the previous one and the new one.
    const row = (id: string) => page.locator('tbody [data-slot="table-row"]').filter({ hasText: id })
    await expect(row('01JG8Q2M…').locator('[data-slot="release-label"]')).toHaveText('v4')
    await expect(row('01JD4H7T…').locator('[data-slot="release-label"]')).toHaveText('v2')
  })

  test('the release page names the release by its label beside the id', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    await expect(page.locator('h1 [data-slot="release-label"]')).toHaveText('v4')
  })

  test('the project page names each channel row by the live release label', async ({ page }) => {
    test.skip(phoneWidth(page), 'the phone row shows no release id, so no label either')
    await go(page, '/p/my-app')
    // The live release of ios/production is the new one, the fourth published on that channel.
    await expect(page.locator('[data-slot="release-label"]', { hasText: 'v4' }).first()).toBeVisible()
  })

  test('the stop dialog names the release devices move to by id and label', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'stop')
    await expect(layer(page).getByRole('heading', { name: 'Stop release?' })).toBeVisible()
    // The sentence ends with the release devices fall back to: the previous one, the third published.
    await expect(layer(page).locator('code', { hasText: '01JF8K3P…' })).toContainText('v3')
  })

  test('the channel activity list gives the release created entry its label', async ({ page }) => {
    await go(page, '/p/my-app/ios/production')
    await page.getByRole('button', { name: 'Show as table' }).first().click()
    // The seed's release.created entry targets the new release, which is v4.
    await expect(page.locator('table.chart-table').filter({ hasText: '01JG8Q2M… v4' })).not.toHaveCount(0)
  })
})

test.describe('Roll back: stopping the newest release', () => {
  /** A release another member's CI publishes while the dialog is open: newer than 01JG8Q2M…, enabled at 100%. */
  const PUBLISHED = '01JH3A4B5C6D7E8F9G0H1J2K3M'

  test('names the release it stops, so one published meanwhile is left alone', async ({ page }) => {
    await go(page, '/p/my-app/ios/production')
    await page.getByRole('button', { name: 'Roll back…' }).click()
    await layer(page)
      .getByRole('radio', { name: /Stop the newest release/ })
      .check()
    await expect(confirmButton(page)).toContainText('Stop v4')
    sql(
      `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256, bundle_size, ` +
        `rollout_percent, enabled, message, created_at) SELECT '${PUBLISHED}', app_id, platform, channel, framework_id, ` +
        `manifest, signature, bundle_sha256, bundle_size, 100, 1, 'Published meanwhile', '2026-12-05T11:50:00.000Z' ` +
        `FROM releases WHERE id = '${IDS.NEW}';`,
    )
    try {
      const request = page.waitForRequest(
        (r) => r.method() === 'PATCH' && r.url().endsWith(`/v1/dash/releases/${IDS.NEW}`),
      )
      await confirmButton(page).click()
      expect((await request).postDataJSON()).toEqual({ enabled: false })
      await expect(toastText(page, 'Stopped v4.')).toBeVisible()
      expect((await stored(page, IDS.NEW)).enabled).toBe(false)
      expect((await stored(page, PUBLISHED)).enabled).toBe(true)
      // The audit log records the stop of the release that was named.
      const audit = await page.request.get(`${ORIGIN}/v1/dash/audit?target=${IDS.NEW}`, { headers })
      const rows = ((await audit.json()) as { entries: { action: string }[] }).entries
      expect(rows[0]?.action).toBe('release.stopped')
    } finally {
      sql(`DELETE FROM releases WHERE id = '${PUBLISHED}';`)
    }
  })

  test('one request leaves per dialog: a second click, in flight or while the layer leaves, sends nothing', async ({
    page,
  }) => {
    await go(page, `/r/${IDS.NEW}`)
    let sent = 0
    await page.route(`**/v1/dash/releases/${IDS.NEW}`, async (route) => {
      if (route.request().method() === 'PATCH') sent += 1
      await route.continue()
    })
    await trigger(page, 'pause')
    const confirm = (await confirmButton(page).elementHandle())!
    const answered = page.waitForResponse((r) => r.request().method() === 'PATCH')
    // Two clicks in one task: the second lands before the button has re-rendered as busy.
    await confirm.evaluate((el) => {
      ;(el as HTMLElement).click()
      ;(el as HTMLElement).click()
    })
    await answered
    // The layer is on its way out. Its button must not be live again.
    await confirm.evaluate((el) => (el as HTMLElement).click())
    await expect(toastText(page, 'Paused at 10%.')).toHaveCount(1)
    await page.waitForTimeout(500)
    expect(sent).toBe(1)
  })
})

test.describe('refusals and races', () => {
  test('a decrease is refused: the slider stops at the current value, by keyboard and by dragging', async ({
    page,
  }) => {
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'raise')
    const thumb = layer(page).getByRole('slider', { name: 'Rollout percent' })
    await thumb.focus()
    await expect(thumb).toHaveAttribute('aria-valuemin', '10')
    for (const key of ['Home', 'ArrowLeft', 'PageDown', 'ArrowDown']) await thumb.press(key)
    await expect(thumb).toHaveAttribute('aria-valuenow', '10')
    await thumb.press('ArrowRight')
    await expect(thumb).toHaveAttribute('aria-valuenow', '11')
    // Dragging the thumb to the far left of the track stops at the current value too.
    const track = (await layer(page).locator('[data-slot="slider"]').boundingBox())!
    const box = (await thumb.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(track.x - 40, box.y + box.height / 2, { steps: 12 })
    await page.mouse.up()
    await expect(thumb).toHaveAttribute('aria-valuenow', '10')
    // At the current value there is nothing to raise.
    await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')
  })

  test('a raise that is lower than another member just made is refused, and the release reloads', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'raise')
    await layer(page).getByRole('button', { name: '25%', exact: true }).click()
    await elsewhere(page, IDS.NEW, { rolloutPercent: 50 })
    const reload = page.waitForRequest((r) => r.url().includes(`/v1/dash/releases/${IDS.NEW}?`))
    await confirmButton(page).click()
    await reload
    await expect(
      page.getByRole('alert').filter({ hasText: 'The rollout is already higher than that. A rollout only goes up.' }),
    ).toBeVisible()
    await expect(layer(page)).toHaveCount(0)
    expect((await stored(page, IDS.NEW)).rolloutPercent).toBe(50)
    await expect(page.getByRole('main')).toContainText('50%')
  })

  test('a 409 on Pause (the release was stopped meanwhile) reloads the release', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'pause')
    await elsewhere(page, IDS.NEW, { enabled: false })
    const reload = page.waitForRequest((r) => r.url().includes(`/v1/dash/releases/${IDS.NEW}?`))
    await confirmButton(page).click()
    await reload
    await expect(
      page.getByRole('alert').filter({ hasText: 'a stopped release cannot be paused; re-enable it first' }),
    ).toBeVisible()
    await expect(layer(page)).toHaveCount(0)
    // The page now offers Re-enable, and no longer Pause.
    await expect(page.locator('[data-action="enable"]:visible, [data-action="actions"]:visible').first()).toBeVisible()
    await expect(page.locator('[data-action="pause"]:visible')).toHaveCount(0)
    expect((await stored(page, IDS.NEW)).enabled).toBe(false)
  })

  test('a paused release’s Raise dialog says it takes effect when you unpause', async ({ page }) => {
    await pausedElsewhere(page)
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'raise')
    await expect(layer(page).getByText('Takes effect when you unpause.')).toBeVisible()
    await layer(page).getByRole('button', { name: '50%', exact: true }).click()
    await confirmButton(page).click()
    await expect(toastText(page, 'Raised to 50%.')).toBeVisible()
    const release = await stored(page, IDS.NEW)
    expect(release.rolloutPercent).toBe(50)
    expect(release.paused).toBe(true)
  })
})

test.describe('type to confirm', () => {
  test('appears above the threshold, and the button waits for the exact words', async ({ page }) => {
    // 01JF8K3P is at 100% on a channel where it is most of the active devices.
    await go(page, `/r/${IDS.PREVIOUS}`)
    await trigger(page, 'stop')
    const box = layer(page).getByRole('textbox')
    await expect(box).toBeVisible()
    await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')
    await box.fill('ios/produc')
    await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')
    await box.fill('ios/production')
    await expect(confirmButton(page)).not.toHaveAttribute('aria-disabled', 'true')
    await confirmButton(page).click()
    await expect(toastText(page, 'Stopped.')).toBeVisible()
    expect((await stored(page, IDS.PREVIOUS)).enabled).toBe(false)
  })

  test('appears for a release with no count yet', async ({ page }) => {
    await go(page, `/r/${IDS.OTHER_NEW}`)
    await trigger(page, 'stop')
    await expect(layer(page).getByText(/there is no count yet/)).toBeVisible()
    await expect(layer(page).getByRole('textbox')).toBeVisible()
    await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')
  })

  test('a sheet with typed input does not close on Escape, a click outside or a flick', async ({ page }, info) => {
    test.skip(!info.project.name.includes('phone'), 'a sheet is a phone layer')
    await go(page, `/r/${IDS.PREVIOUS}`)
    await trigger(page, 'stop')
    const sheet = layer(page)
    await sheet.getByRole('textbox').fill('ios')
    await page.keyboard.press('Escape')
    await expect(sheet).toBeVisible()
    // A click on the page behind it.
    await page.mouse.click(180, 40)
    await expect(sheet).toBeVisible()
    // A flick down from the handle.
    const handle = (await sheet.locator('[data-slot="sheet-handle"]').boundingBox())!
    const x = handle.x + handle.width / 2
    await page.mouse.move(x, handle.y + 4)
    await page.mouse.down()
    await page.mouse.move(x, handle.y + 400, { steps: 4 })
    await page.mouse.up()
    await page.waitForTimeout(500)
    await expect(sheet).toBeVisible()
    // Only Cancel closes it.
    await sheet.getByRole('button', { name: 'Cancel' }).click()
    await expect(sheet).toHaveCount(0)
  })

  test('a sheet with nothing typed closes on Escape', async ({ page }, info) => {
    test.skip(!info.project.name.includes('phone'), 'a sheet is a phone layer')
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'stop')
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(layer(page)).toHaveCount(0)
  })
})

test.describe('Unpause and Re-enable', () => {
  test('Unpause starts on Cancel and shows the open alert and the auto-pause', async ({ page }) => {
    await patchRelease(page, IDS.NEW, pausedRelease({ alert: true, autoPaused: true }))
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'unpause')
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
    await expect(layer(page).getByText(/Alert #12 is open: failure rate/)).toBeVisible()
    await expect(layer(page).getByText(/The failure-rate check paused this .* It won’t pause it again\./)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(layer(page)).toHaveCount(0)
    // Focus goes back to the control that opened it.
    await expect(page.locator('[data-action="unpause"]:visible, [data-action="actions"]:visible').first()).toBeFocused()
  })

  test('Unpause without an alert has no alert row', async ({ page }) => {
    await patchRelease(page, IDS.NEW, pausedRelease())
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'unpause')
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
    await expect(layer(page).getByText(/Alert #/)).toHaveCount(0)
  })

  test('Re-enable starts on Cancel', async ({ page }) => {
    await go(page, `/r/${IDS.STOPPED}`)
    await trigger(page, 'enable')
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
    await expect(layer(page).getByText(/It goes live at 100%\./)).toBeVisible()
  })
})

test.describe('the toast’s Unpause…', () => {
  test('unpauses the release that was paused, even after the page moved to another release', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'pause')
    await confirmButton(page).click()
    const toast = toastText(page, 'Paused at 10%.')
    await expect(toast).toBeVisible()
    // Client-side navigation, so the page's actions keep their state: the member moves on to the previous release.
    await page.evaluate((id) => {
      history.pushState({}, '', `/r/${id}`)
      window.dispatchEvent(new PopStateEvent('popstate'))
    }, IDS.PREVIOUS)
    await expect(page.locator('#page-title')).toContainText('01JF8K3P')
    await toast.getByRole('button', { name: 'Unpause…' }).click()
    // The dialog is about the paused release (at 10%), not the one on the page (at 100%).
    await expect(layer(page).getByRole('heading', { name: 'Unpause rollout at 10%?' })).toBeVisible()
    await expect(layer(page)).toContainText('01JG8Q2M…')
    await confirmButton(page).click()
    await expect(toastText(page, 'Unpaused at 10%.')).toBeVisible()
    expect((await stored(page, IDS.NEW)).paused).toBe(false)
    expect((await stored(page, IDS.PREVIOUS)).paused).toBe(false)
  })
})

test.describe('dialog details', () => {
  test('Stop on a release with no older live release names the store build', async ({ page }) => {
    // 01JD4H7T… is the oldest live release on its channel: its devices go to the store build.
    await go(page, `/r/${IDS.OLDER}`)
    await trigger(page, 'stop')
    const estimate = layer(page).locator('#action-estimate')
    await expect(estimate).toContainText(/on their next launch, to the bundle in the store build\.$/)
    await expect(estimate).not.toContainText('to to')
  })

  test('a failure row goes when the choice it was about changes', async ({ page }) => {
    await go(page, '/p/my-app/ios/production')
    await page.route('**/v1/dash/rollback', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: '{"error":"unavailable","message":"Busy."}',
      }),
    )
    await page.getByRole('button', { name: 'Roll back…' }).click()
    await layer(page)
      .getByRole('radio', { name: /Store build/ })
      .check()
    await layer(page).getByRole('textbox').fill('ios/production')
    await confirmButton(page).click()
    await expect(layer(page).getByRole('alert')).toContainText('Couldn’t roll back.')
    await expect(confirmButton(page)).toContainText('Try again')
    await layer(page)
      .getByRole('radio', { name: /A specific release/ })
      .check()
    await expect(layer(page).getByRole('alert')).toHaveCount(0)
    await expect(confirmButton(page)).not.toContainText('Try again')
  })

  test('the dialog’s description is the estimate sentence, not the controls around it', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'raise')
    await expect(layer(page)).toHaveAccessibleDescription(/^Up to about .* more devices can get this release/)
    await expect(layer(page)).not.toHaveAccessibleDescription(/Presets/)
  })

  test('the Roll back button is hidden on a channel with no enabled release', async ({ page }) => {
    await go(page, '/p/my-app/ios/staging')
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Roll back…' })).toHaveCount(0)
  })
})

test.describe('the bar past 640 px', () => {
  test('once the header has scrolled away, the bar holds its buttons and they work', async ({ page }, info) => {
    test.skip(!info.project.name.includes('desktop'), 'a bar of buttons is a wide-screen control')
    await go(page, `/r/${IDS.NEW}`)
    const bar = page.locator('[data-slot="action-bar"]')
    await expect(bar).toBeHidden()
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    await expect(bar).toBeVisible()
    await expect(bar.getByRole('button', { name: 'Stop release…' })).toBeVisible()
    await expect(bar.getByRole('button', { name: 'Raise rollout…' })).toBeVisible()
    await bar.getByRole('button', { name: 'Pause rollout…' }).click()
    await expect(layer(page).getByRole('heading', { name: 'Pause rollout at 10%?' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(layer(page)).toHaveCount(0)
    // Focus goes back to the button the member can see, not to the header's scrolled-away twin.
    await expect(bar.getByRole('button', { name: 'Pause rollout…' })).toBeFocused()
  })

  test('a sheet opened on a phone does not wait to open when the window grows and shrinks again', async ({
    page,
  }, info) => {
    test.skip(!info.project.name.includes('phone'), 'a sheet is a phone layer')
    await go(page, `/r/${IDS.NEW}`)
    await page.locator('[data-action="actions"]:visible').click()
    await expect(layer(page).getByRole('heading', { name: 'Actions' })).toBeVisible()
    await page.setViewportSize({ width: 1280, height: 800 })
    await expect(layer(page)).toHaveCount(0)
    await page.setViewportSize({ width: 375, height: 812 })
    await page.waitForTimeout(400)
    await expect(layer(page)).toHaveCount(0)
  })
})

test.describe('roles', () => {
  test('a viewer can read the release and its actions are off, with the reason', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`, 'viewer')
    if (phoneWidth(page)) {
      // Under a finger there is no tooltip, so the sheet says why in a line the rows point at.
      await expect(page.locator('[data-slot="action-bar"] [data-action="actions"]')).toBeVisible()
      await page.locator('[data-action="actions"]:visible').click()
      const pause = layer(page).locator('[data-action-item="pause"]')
      await expect(pause).toHaveAttribute('aria-disabled', 'true')
      await expect(layer(page).getByText('Releasers and owners can change a release.')).toBeVisible()
      await expect(pause).toHaveAccessibleDescription('Releasers and owners can change a release.')
      return
    }
    const pause = page.locator('[data-slot="release-actions"] [data-action="pause"]')
    await expect(pause).toBeDisabled()
    await pause.hover()
    await expect(page.getByRole('tooltip')).toContainText('Releasers and owners can pause a rollout.')
  })
})

test.describe('the ActionBar', () => {
  test('a state with no primary action shows Actions…, and Stop release… is never the bar’s own button', async ({
    page,
  }, info) => {
    test.skip(!info.project.name.includes('phone'), 'the ActionBar is a phone control')
    for (const id of [IDS.NEW, IDS.PREVIOUS, IDS.STOPPED]) {
      await go(page, `/r/${id}`)
      const bar = page.locator('[data-slot="action-bar"]')
      await expect(bar.locator('[data-box="action"]')).toHaveText('Actions…')
      // The bar also holds the wide screen's buttons, which are hidden here: none of them is on screen.
      await expect(bar.locator('[data-action="stop"]:visible')).toHaveCount(0)
      await expect(bar.getByRole('button', { name: 'Stop release…' })).toHaveCount(0)
    }
    // A paused release has a primary, and it is Unpause.
    await patchRelease(page, IDS.NEW, pausedRelease())
    await go(page, `/r/${IDS.NEW}`)
    await expect(page.locator('[data-slot="action-bar"] [data-box="action"]')).toHaveText('Unpause rollout…')
  })

  test('the Actions… sheet lists the allowed actions and puts Cancel in the bar’s box', async ({ page }, info) => {
    test.skip(!info.project.name.includes('phone'), 'the ActionBar is a phone control')
    await go(page, `/r/${IDS.NEW}`)
    const button = page.locator('[data-slot="action-bar"] [data-box="action"]')
    await button.click()
    await expect(layer(page).getByRole('heading', { name: 'Actions' })).toBeVisible()
    await expect(layer(page).locator('[data-action-item]')).toHaveText([
      'Stop release…',
      'Pause rollout…',
      'Raise rollout…',
    ])
    await page.waitForTimeout(450)
    // Under the scrim the bar keeps only its primary button, and that is the box the sheet's button takes.
    const before = (await button.boundingBox())!
    const cancel = (await layer(page).getByRole('button', { name: 'Cancel' }).boundingBox())!
    expect(Math.abs(cancel.x - before.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(cancel.y - before.y)).toBeLessThanOrEqual(1)
    expect(Math.abs(cancel.width - before.width)).toBeLessThanOrEqual(1)
    expect(Math.abs(cancel.height - before.height)).toBeLessThanOrEqual(1)
  })

  test('a sheet’s confirm button sits exactly where the ActionBar’s button was', async ({ page }, info) => {
    test.skip(!info.project.name.includes('phone'), 'the ActionBar is a phone control')
    await patchRelease(page, IDS.NEW, pausedRelease())
    await go(page, `/r/${IDS.NEW}`)
    const button = page.locator('[data-slot="action-bar"] [data-box="action"]')
    await button.click()
    await layer(page).waitFor()
    await page.waitForTimeout(450)
    const before = (await button.boundingBox())!
    const confirm = (await confirmButton(page).boundingBox())!
    expect(Math.abs(confirm.x - before.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(confirm.y - before.y)).toBeLessThanOrEqual(1)
    expect(Math.abs(confirm.width - before.width)).toBeLessThanOrEqual(1)
    expect(Math.abs(confirm.height - before.height)).toBeLessThanOrEqual(1)
  })

  test('a tap within 400 ms of the button changing does nothing and shows no press (after Pause)', async ({
    page,
  }, info) => {
    test.skip(!info.project.name.includes('phone'), 'the ActionBar is a phone control')
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'pause')
    await confirmButton(page).click()
    // The sheet leaves, the bar's button becomes Unpause…; a tap meant for the old button lands in that moment.
    const button = page.locator('[data-slot="action-bar"] [data-box="action"]')
    await expect(button).toHaveText('Unpause rollout…')
    const box = (await button.boundingBox())!
    const guarded = await button.evaluate((el) => getComputedStyle(el).pointerEvents)
    expect(guarded).toBe('none')
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await page.waitForTimeout(100)
    await expect(layer(page)).toHaveCount(0)
    // After the guard it answers.
    await page.waitForTimeout(450)
    expect(await button.evaluate((el) => getComputedStyle(el).pointerEvents)).not.toBe('none')
    await button.click()
    await expect(layer(page).getByRole('heading', { name: 'Unpause rollout at 10%?' })).toBeVisible()
  })

  test('the guard also covers a refetch that changes the button, and the toast’s Unpause…', async ({ page }, info) => {
    test.skip(!info.project.name.includes('phone'), 'the ActionBar is a phone control')
    // A refetch: the next release answer has an open alert, so Pause becomes the primary action.
    let alert = false
    await patchRelease(page, IDS.NEW, (body) => {
      if (alert) body.openAlert = { number: 12, openedAt: NOW, autoPausedAt: null }
    })
    await go(page, `/r/${IDS.NEW}`)
    const button = page.locator('[data-slot="action-bar"] [data-box="action"]')
    await expect(button).toHaveText('Actions…')
    alert = true
    // The page's clock is fixed, so nothing goes stale by itself: move it past the 30 s the release stays fresh.
    await page.clock.setFixedTime(new Date(Date.parse(NOW) + 60_000))
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
      window.dispatchEvent(new Event('focus'))
    })
    await expect(button).toHaveText('Pause rollout…')
    const box = (await button.boundingBox())!
    expect(await button.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none')
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await page.waitForTimeout(100)
    await expect(layer(page)).toHaveCount(0)
  })

  test('Unpause from the toast, then a tap on the bar right after the sheet leaves does nothing', async ({
    page,
  }, info) => {
    test.skip(!info.project.name.includes('phone'), 'the ActionBar is a phone control')
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'pause')
    await confirmButton(page).click()
    await toastText(page, 'Paused at 10%.').getByRole('button', { name: 'Unpause…' }).click()
    await layer(page).waitFor()
    await confirmButton(page).click()
    const button = page.locator('[data-slot="action-bar"] [data-box="action"]')
    await expect(button).toHaveText('Actions…')
    const box = (await button.boundingBox())!
    expect(await button.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none')
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await page.waitForTimeout(100)
    await expect(layer(page)).toHaveCount(0)
  })
})

test.describe('chart events', () => {
  test('pausing adds a pause mark on today in all four charts, reachable and readable with the keyboard', async ({
    page,
  }) => {
    // Seven days: a lane's marks merge when they are closer than 24 px, and on a phone's 14 days yesterday's rollout and
    // today's alert are. The clock is fixed, so nothing here depends on the time of day.
    await go(page, `/r/${IDS.NEW}?days=7`)
    const charts = ['downloads', 'healthy', 'active', 'failure']
    const lastMark = (chart: string) => page.locator(`[data-chart="${chart}"] .chart-lane button`).last()
    // Today already holds the alert that opened at 11:46: one mark.
    for (const chart of charts) await expect(lastMark(chart)).toHaveAttribute('aria-label', /Alert #12 opened/)

    await trigger(page, 'pause')
    await confirmButton(page).click()
    await expect(toastText(page, 'Paused at 10%.')).toBeVisible()
    // The two events share today, so each lane's last mark is now a chip that holds both.
    for (const chart of charts) {
      await expect(lastMark(chart)).toHaveClass(/chart-chip/)
      await expect(lastMark(chart)).toHaveAttribute('aria-label', /2 events/)
    }

    // The toast comes as the confirm sheet starts to leave. When the sheet has gone, focus returns to the control that
    // opened it (release-actions `restoreFocus`), and that takes focus from a mark focused before then. Wait for it.
    await expect(page.locator('[role="alertdialog"], [role="dialog"]')).toHaveCount(0)
    await expect(page.locator('body')).not.toBeFocused()

    // The keyboard: the first chart's lane is the one tab stop, End goes to the newest mark, and its tooltip reads.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    const first = page.locator('[data-chart="downloads"] .chart-lane button[tabindex="0"]')
    await first.focus()
    await page.keyboard.press('End')
    await expect(lastMark('downloads')).toBeFocused()
    await expect(page.locator('.chart-tip')).toContainText('Paused at 10%')
    await expect(page.locator('.chart-tip')).toContainText('Sam Rivera')
    // Every chart shows the same cursor, so the others follow along.
    await expect(page.locator('.chart-cross')).toHaveCount(4)
  })

  test('the table view has an Events column that names the pause', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'pause')
    await confirmButton(page).click()
    await expect(toastText(page, 'Paused at 10%.')).toBeVisible()
    await page.getByRole('button', { name: /table/i }).first().click()
    const table = page.locator('[data-chart-table], table').filter({ hasText: 'Events' }).first()
    await expect(table).toContainText('Paused at 10%')
  })
})

test.describe('the audit log', () => {
  test('clearing the filter chip leaves focus on the page’s heading', async ({ page }) => {
    await go(page, `/settings/audit?target=${IDS.PREVIOUS}`)
    await page.locator('[data-slot="filter-chip"]').getByRole('button', { name: 'Clear filter' }).click()
    await expect(page).toHaveURL(`${ORIGIN}/settings/audit`)
    await expect(page.locator('#page-title')).toBeFocused()
  })

  test('the release page’s Audit panel shows the newest rows and refetches after an action', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    const panel = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Audit', exact: true }) })
    await trigger(page, 'pause')
    await confirmButton(page).click()
    await expect(toastText(page, 'Paused at 10%.')).toBeVisible()
    await expect(panel.getByText('Paused at 10%')).toBeVisible()
    await expect(panel.getByText('Sam Rivera').first()).toBeVisible()
    await page.getByRole('link', { name: 'View all' }).click()
    await expect(page).toHaveURL(new RegExp(`/settings/audit\\?target=${IDS.NEW}$`))
  })

  test('Settings → Audit lists every change, newest first, with who and on what', async ({ page }) => {
    await go(page, '/settings/audit')
    const log = page.getByRole('region', { name: 'Audit log' })
    await expect(log).toContainText('Alert #12 opened')
    await expect(log).toContainText('Failure-rate check')
    await expect(log).toContainText('svc:github-actions')
    await expect(log).toContainText('Rollout 5% → 10%')
    await expect(log).toContainText('ios/production')
    // The release links to its page.
    const link = log.getByRole('link', { name: '01JG8Q2M…' }).first()
    await expect(link).toHaveAttribute('href', `/r/${IDS.NEW}`)
    // No `Load older` when everything fits one page.
    await expect(page.getByRole('button', { name: 'Load older' })).toHaveCount(0)
  })

  test('the ?target= chip filters to one release and clears', async ({ page }) => {
    await go(page, `/settings/audit?target=${IDS.PREVIOUS}`)
    const chip = page.locator('[data-slot="filter-chip"]')
    await expect(chip).toContainText('Release 01JF8K3P…')
    const log = page.getByRole('region', { name: 'Audit log' })
    await expect(log).toContainText('Rollout 10% → 100%')
    await expect(log).not.toContainText('Rollout 5% → 10%')
    await chip.getByRole('button', { name: 'Clear filter' }).click()
    await expect(page).toHaveURL(`${ORIGIN}/settings/audit`)
    await expect(chip).toHaveCount(0)
    await expect(log).toContainText('Rollout 5% → 10%')
  })

  test('a release with nothing logged says so', async ({ page }) => {
    await go(page, `/settings/audit?target=${IDS.STOPPED}`)
    await expect(page.getByRole('heading', { name: 'Nothing logged for this release' })).toBeVisible()
  })

  test('Load older fetches the next 50 rows with the before cursor', async ({ page }) => {
    const rows = Array.from(
      { length: 60 },
      (_, i) =>
        `INSERT INTO audit (at, actor, action, target, detail) VALUES ('2026-11-${String(1 + (i % 28)).padStart(2, '0')}T10:00:00.000Z', ` +
        `'user:u-sam', 'release.rollout', '${IDS.NEW}', '{"from":${i},"to":${i + 1}}');`,
    ).join('\n')
    sql(rows)
    await go(page, '/settings/audit')
    const body = page.getByRole('region', { name: 'Audit log' })
    const count = () => body.locator('tbody tr, ul > li').filter({ visible: true }).count()
    await expect.poll(count).toBe(50)
    const more = page.waitForRequest((r) => /\/v1\/dash\/audit\?.*before=\d+/.test(r.url()))
    await page.getByRole('button', { name: 'Load older' }).click()
    await more
    await expect.poll(count).toBe(66)
    await expect(page.getByRole('button', { name: 'Load older' })).toHaveCount(0)
  })

  test('a token or the admin token shows in mono, a removed member as such', async ({ page }) => {
    sql(
      `INSERT INTO audit (at, actor, action, target, detail) VALUES ('2026-12-05T11:00:00.000Z', 'admin-token', 'owner.claimed', NULL, '{}');` +
        `INSERT INTO audit (at, actor, action, target, detail) VALUES ('2026-12-05T11:01:00.000Z', 'user:gone', 'passkey.added', NULL, '{}');`,
    )
    await go(page, '/settings/audit')
    const log = page.getByRole('region', { name: 'Audit log' })
    await expect(log).toContainText('Claimed the deployment')
    await expect(log.locator('.mono-12:visible', { hasText: 'admin-token' }).first()).toBeVisible()
    await expect(log).toContainText('removed member')
    await expect(log).toContainText('Added a passkey')
  })
})

/** The seconds in a computed `animation-duration`, which can list several. */
const seconds = (value: string) => Math.max(...value.split(',').map((part) => Number.parseFloat(part)))

test.describe('motion', () => {
  test('a layer leaves in about 70% of the time it takes to arrive, and arrives without an ease-in', async ({
    page,
  }) => {
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'raise')
    await expect(layer(page).getByRole('heading', { name: 'Raise rollout' })).toBeVisible()
    await page.waitForTimeout(400)
    // Every running animation changes only transform and opacity.
    const animated = await page.evaluate(() =>
      document
        .getAnimations()
        .flatMap((a) => (a.effect as KeyframeEffect).getKeyframes().flatMap((k) => Object.keys(k)))
        .filter((key) => !['offset', 'easing', 'composite', 'computedOffset'].includes(key)),
    )
    expect(
      animated.every((key) => key === 'transform' || key === 'opacity' || key === 'translate' || key === 'scale'),
    ).toBe(true)
    const measured = await page.evaluate(async () => {
      const el = [...document.querySelectorAll('[role="dialog"]')].find((d) =>
        d.textContent?.includes('Raise to'),
      ) as HTMLElement
      const read = () => {
        const style = getComputedStyle(el)
        return { name: style.animationName, duration: style.animationDuration, easing: style.animationTimingFunction }
      }
      const enter = read()
      await new Promise<void>((resolve) => {
        const watch = new MutationObserver(() => {
          if (el.getAttribute('data-state') === 'closed') {
            watch.disconnect()
            resolve()
          }
        })
        watch.observe(el, { attributes: true, attributeFilter: ['data-state'] })
        ;[...el.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!.click()
      })
      return { enter, exit: read() }
    })
    const enter = seconds(measured.enter.duration)
    const exit = seconds(measured.exit.duration)
    expect(enter).toBeGreaterThan(0)
    // Each exit is 70% of its enter, within a millisecond.
    expect(Math.abs((exit - 0.7 * enter) * 1000)).toBeLessThanOrEqual(1)
    // Something a member tapped never starts slow: no ease-in on the way in.
    expect(measured.enter.easing).not.toMatch(/^ease-in\b|cubic-bezier\(0\.4(2)?, 0, 1, 1\)/)
    expect(measured.enter.easing).not.toBe('ease')
  })

  test('under reduced motion a layer and a toast only fade', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'pause')
    await layer(page).waitFor()
    const layerAnimation = await page.evaluate(
      () => getComputedStyle(document.querySelector('[role="dialog"], [role="alertdialog"]')!).animationName,
    )
    await confirmButton(page).click()
    await expect(toastText(page, 'Paused at 10%.')).toBeVisible()
    const toastAnimation = await page.evaluate(
      () => getComputedStyle(document.querySelector('[data-sonner-toast]')!).animationName,
    )
    const properties = await page.evaluate(
      (names) => {
        const found: Record<string, string[]> = {}
        for (const sheet of document.styleSheets) {
          const walk = (rules: CSSRuleList) => {
            for (const rule of rules) {
              if (rule instanceof CSSKeyframesRule && names.includes(rule.name)) {
                found[rule.name] = [...rule.cssRules].flatMap((frame) => [...(frame as CSSKeyframeRule).style])
              } else if ('cssRules' in rule) walk((rule as CSSGroupingRule).cssRules)
            }
          }
          try {
            walk(sheet.cssRules)
          } catch {
            // A sheet from another origin can't be read.
          }
        }
        return found
      },
      [layerAnimation, toastAnimation],
    )
    for (const name of [layerAnimation, toastAnimation]) {
      expect(properties[name], name).toBeDefined()
      expect(new Set(properties[name])).toEqual(new Set(['opacity']))
    }
  })

  test('a toast stays in the corner of the window, not at the bottom of the page', async ({ page }) => {
    await go(page, `/r/${IDS.NEW}`)
    await trigger(page, 'pause')
    await confirmButton(page).click()
    const toast = toastText(page, 'Paused at 10%.')
    await expect(toast).toBeVisible()
    await page.waitForTimeout(400)
    const box = (await toast.boundingBox())!
    const viewport = page.viewportSize()!
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height - 8)
    expect(box.y).toBeGreaterThan(0)
  })
})
