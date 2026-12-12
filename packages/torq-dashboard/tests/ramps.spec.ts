/**
 * Ramps in the console (docs/designs/guarded-rollouts.md, section 9; docs/designs/dashboard.md, Release actions by
 * state, Dialogs and changes): the Ramp panel in each state, Set up, Edit and Replace, Edit, Cancel and Resume against
 * the routes, the actions of each state, and the ramp's words in the channel table, the inbox, the audit rows and
 * Settings → Checks. The fixture's database has no ramps, so the panel's states are made by changing the release's
 * answer (`withRamp`); the writes go to the fixture's own server. Each test starts from `resetDb()`, which deletes
 * every ramp. The pictures and axe runs of each dialog and sheet are the screens in tests/screens.ts.
 */
import { expect, test, type Page } from '@playwright/test'
import type { Item, ItemResponse } from 'torq-protocol'
import { FRAMEWORK, IDS, NOW } from './fixtures/seed'
import { resetDb, sql } from './fixtures/reset'
import {
  ORIGIN,
  fixClock,
  heldRamp,
  layer,
  mock,
  openFromMenu,
  pausedRelease,
  rampDetail,
  rampOf,
  settle,
  signIn,
  trigger,
  withAudit,
  withCurrentRamps,
  withRamp,
} from './screens'

const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1280) < 640

async function go(page: Page, path: string, role: 'owner' | 'viewer' = 'owner'): Promise<void> {
  await fixClock(page.context())
  await signIn(page.context(), role)
  await page.goto(`${ORIGIN}${path}`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
}

const headers = { 'x-torq': '1', 'x-torq-now': NOW, origin: ORIGIN, 'content-type': 'application/json' }
const confirmButton = (page: Page) => layer(page).locator('[data-slot="confirm"]')
const toastText = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text })
const panel = (page: Page) => page.locator('[data-ramp]')
const RELEASE = `/r/${IDS.NEW}`

/** The fixture's new release has an open alert (#12); these tests are about ramps, so it starts without one. */
const noAlert = (body: { openAlert: unknown }) => {
  body.openAlert = null
}

/** What the server holds for the release: the release's own fields and its ramp. */
async function stored(page: Page) {
  const response = await page.request.get(`${ORIGIN}/v1/dash/releases/${IDS.NEW}?days=7`, { headers })
  return (
    (await response.json()) as {
      release: {
        paused: boolean
        rolloutPercent: number
        ramp: {
          state: string
          steps: number[]
          dwellMinutes: number
          minSample: number
          endReason: string | null
        } | null
      }
    }
  ).release
}

/** A ramp made behind the page's back, on the real server. */
async function started(page: Page, body: Record<string, unknown> = { steps: [5, 10, 25, 100], dwellMinutes: 120 }) {
  await fixClock(page.context())
  await signIn(page.context(), 'owner')
  const response = await page.request.put(`${ORIGIN}/v1/dash/releases/${IDS.NEW}/ramp`, { headers, data: body })
  expect(response.ok(), await response.text()).toBe(true)
}

/** The row of a held ramp that the ramp check wrote, and the release it paused. */
const HELD = `
INSERT INTO ramps (release_id, app_id, platform, channel, framework_id, steps, step, dwell_minutes, threshold, min_sample,
  reference_devices, state, step_started_at, step_from, base_applied, base_failed, reason, detail, checked_at, op,
  created_by, created_at)
VALUES ('${IDS.NEW}', 'my-app', 'ios', 'production', '${FRAMEWORK}', '[5,10,25,100]', 1, 120, 0.05, 50, 5000, 'held',
  '2026-12-05T10:00:00.000Z', 5, 0, 0, 'failure_rate', '${JSON.stringify(rampDetail({ n: 80, failed: 10, rate: 0.125, lower: 0.056, upper: 0.2 }))}',
  '2026-12-05T11:45:00.000Z', 'op-held', 'user:u-sam', '2026-12-05T09:00:00.000Z');
UPDATE releases SET paused = 1 WHERE id = '${IDS.NEW}';`

test.beforeEach(() => resetDb())
test.afterAll(() => resetDb())

test.describe('the Ramp panel', () => {
  test('a release with no ramp has no panel', async ({ page }) => {
    await go(page, RELEASE)
    await expect(panel(page)).toHaveCount(0)
  })

  test('a new ramp: step 1, six gates waiting, and the wait for the first check', async ({ page }) => {
    await withRamp(rampOf({ step: 0, reason: 'new', detail: null, checkedAt: null, stepFrom: 0 }))(page)
    await go(page, RELEASE)
    await expect(panel(page)).toHaveAttribute('data-ramp', 'active')
    await expect(panel(page)).toContainText('Step 1 of 4')
    await expect(panel(page)).toContainText('Waiting for the first check, within 15 minutes.')
    // No check has run, so there is no "as of" time.
    await expect(panel(page)).not.toContainText('as of the')
    await expect(panel(page).locator('[data-gate]')).toHaveCount(6)
    await expect(panel(page).locator('[data-gate][data-state="waiting"]')).toHaveCount(6)
    await expect(panel(page).locator('[data-gate]').first()).toContainText('Not checked yet')
  })

  test('dwell: the track, the sentence, the six gates in order, and the next step’s estimate', async ({ page }) => {
    await withRamp(rampOf())(page)
    await go(page, RELEASE)
    await expect(panel(page)).toContainText('Step 2 of 4')
    const marks = await panel(page)
      .locator('[data-slot="ramp-track"] li')
      .evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.mark))
    expect(marks).toEqual(['passed', 'current', 'next', 'next'])
    await expect(panel(page).locator('[data-slot="ramp-track"] li[aria-current="step"]')).toHaveText(/10%/)
    await expect(panel(page).locator('[data-slot="ramp-sentence"]')).toContainText(
      'Waiting until 12:40: each step lasts at least 2 hours.',
    )
    await expect(panel(page).locator('[data-slot="ramp-sentence"]')).toContainText('as of the 11:45 check')
    const gates = await panel(page)
      .locator('[data-gate]')
      .evaluateAll((els) => els.map((el) => [(el as HTMLElement).dataset.gate, (el as HTMLElement).dataset.state]))
    expect(gates).toEqual([
      ['failure_cap', 'passed'],
      ['failure_rate', 'passed'],
      ['regression', 'passed'],
      ['dwell', 'waiting'],
      ['sample', 'waiting'],
      ['rate_high', 'passed'],
    ])
    await expect(panel(page).locator('[data-gate="dwell"]')).toContainText('1 h 20 min of 2 h')
    await expect(panel(page).locator('[data-slot="ramp-next"]')).toHaveText(
      /^Next: 25%, up to about [\d,]+ more devices?\.$/,
    )
  })

  test('sample: launches so far', async ({ page }) => {
    await withRamp(rampOf({ reason: 'sample' }))(page)
    await go(page, RELEASE)
    await expect(panel(page)).toContainText('Waiting for launches: 34 of 50 on this step.')
    await expect(panel(page).locator('[data-gate="sample"]')).toContainText('34 of 50 launches')
  })

  test('rate_high: the point rate against the threshold', async ({ page }) => {
    const detail = rampDetail({
      n: 50,
      applied: 47,
      failed: 3,
      rate: 0.06,
      gates: {
        failure_cap: 'passed',
        failure_rate: 'passed',
        regression: 'passed',
        dwell: 'passed',
        sample: 'passed',
        rate_high: 'waiting',
      },
    })
    await withRamp(rampOf({ reason: 'rate_high', detail }))(page)
    await go(page, RELEASE)
    await expect(panel(page)).toContainText(
      'Waiting for the failure rate to fall under 5%: 6.0% on this step (3 of 50).',
    )
    await expect(panel(page).locator('[data-gate="rate_high"]')).toContainText('6.0% against 5.0%')
  })

  test('regression: more failures than the previous release', async ({ page }) => {
    const detail = rampDetail({
      n: 50,
      applied: 47,
      failed: 3,
      rate: 0.06,
      comparison: { releaseId: IDS.PREVIOUS, label: 3, n: 1000, failed: 10, verdict: 'higher', points: 5 },
      gates: {
        failure_cap: 'passed',
        failure_rate: 'passed',
        regression: 'waiting',
        dwell: 'passed',
        sample: 'passed',
        rate_high: 'waiting',
      },
    })
    await withRamp(rampOf({ reason: 'regression', detail }))(page)
    await go(page, RELEASE)
    await expect(panel(page)).toContainText(
      'This step fails more often than v3 (6.0% against 1.0%). Waiting until more launches clear it or a person acts: raise by hand or cancel.',
    )
  })

  test('held: critical, the hold’s sentence, a failed gate and no next step', async ({ page }) => {
    await withRamp(heldRamp(), pausedRelease())(page)
    await go(page, RELEASE)
    await expect(panel(page)).toHaveAttribute('data-ramp', 'held')
    await expect(panel(page)).toContainText(
      'Held at 10%: the failure rate on this step is at least 5.6%, above 5%. The release is paused.',
    )
    await expect(panel(page).locator('[data-gate="failure_rate"]')).toHaveAttribute('data-state', 'failed')
    await expect(panel(page).locator('[data-slot="ramp-next"]')).toHaveCount(0)
  })

  test('waiting to end after a stop: one line, no gates', async ({ page }) => {
    await withRamp(rampOf(), (body) => {
      body.release.state = 'stopped'
      body.release.enabled = false
    })(page)
    await go(page, RELEASE)
    await expect(panel(page)).toHaveAttribute('data-ramp', 'ending')
    await expect(panel(page)).toContainText('The ramp ends at the next check.')
    await expect(panel(page).locator('[data-gate]')).toHaveCount(0)
  })

  test('waiting to end after an unpause of a held ramp', async ({ page }) => {
    // The ramp is held, and the release is live: a person unpaused it.
    await withRamp(heldRamp())(page)
    await go(page, RELEASE)
    await expect(panel(page)).toHaveAttribute('data-ramp', 'ending')
    await expect(panel(page)).toContainText('The ramp ends at the next check.')
  })

  test('done: one line with the day and the time', async ({ page }) => {
    const done = rampOf({
      state: 'done',
      step: 3,
      reason: null,
      detail: null,
      endReason: 'done',
      endedBy: 'guard',
      endedAt: '2026-12-04T07:00:00.000Z',
    })
    await withRamp(done)(page)
    await go(page, RELEASE)
    await expect(panel(page)).toHaveAttribute('data-ramp', 'finished')
    await expect(panel(page)).toHaveText('Ramp finished at 100% on 4 Dec, 07:00')
  })

  test('ended by a cancel: who and when', async ({ page }) => {
    const ended = rampOf({
      state: 'ended',
      reason: null,
      detail: null,
      endReason: 'cancelled',
      endedBy: 'user:u-sam',
      endedAt: '2026-12-05T11:50:00.000Z',
    })
    await withRamp(ended)(page)
    await withAudit([
      {
        id: 99,
        at: '2026-12-05T11:50:00.000Z',
        actor: 'user:u-sam',
        actorName: 'Sam Rivera',
        action: 'ramp.ended',
        target: IDS.NEW,
        channel: 'ios/production',
        label: 4,
        detail: { cause: 'cancelled', step: 2, percent: 10 },
      },
    ])(page)
    await go(page, RELEASE)
    await expect(panel(page)).toHaveAttribute('data-ramp', 'ended')
    await expect(panel(page)).toHaveText('Ramp cancelled by Sam Rivera on 5 Dec, 11:50')
  })

  test('ended by an unpause: the ramp check ended it, and says who unpaused the release', async ({ page }) => {
    const ended = rampOf({
      state: 'ended',
      reason: null,
      detail: null,
      endReason: 'cancelled',
      endedBy: 'user:u-sam',
      endedAt: '2026-12-05T11:45:00.000Z',
    })
    await withRamp(ended)(page)
    const row = (id: number, actor: string, action: string, detail: Record<string, unknown> | null) => ({
      id,
      at: '2026-12-05T11:45:00.000Z',
      actor,
      actorName: actor.startsWith('user:') ? 'Sam Rivera' : null,
      action,
      target: IDS.NEW,
      channel: 'ios/production',
      label: 4,
      detail,
    })
    await withAudit([
      row(100, 'guard', 'ramp.ended', { cause: 'cancelled', step: 2, percent: 10, by: 'user:u-sam' }),
      row(99, 'user:u-sam', 'release.unpaused', { percent: 10 }),
    ])(page)
    await go(page, RELEASE)
    await expect(panel(page)).toHaveText(/^Ramp cancelled: v\d+ was unpaused by Sam Rivera$/)
  })

  test('ended by a stop', async ({ page }) => {
    const ended = rampOf({
      state: 'ended',
      reason: null,
      detail: null,
      endReason: 'stopped',
      endedBy: 'user:u-sam',
      endedAt: '2026-12-05T11:45:00.000Z',
    })
    await withRamp(ended, (body) => {
      body.release.state = 'stopped'
      body.release.enabled = false
    })(page)
    await withAudit([
      {
        id: 99,
        at: '2026-12-05T11:40:00.000Z',
        actor: 'user:u-sam',
        actorName: 'Sam Rivera',
        action: 'release.stopped',
        target: IDS.NEW,
        channel: 'ios/production',
        label: 4,
        detail: null,
      },
    ])(page)
    await go(page, RELEASE)
    await expect(panel(page)).toHaveText(/^Ramp ended: v\d+ was stopped by Sam Rivera$/)
  })
})

test.describe('Set up ramp, Edit ramp and Replace ramp', () => {
  const field = (page: Page, label: string) => layer(page).getByLabel(label, { exact: true })

  test('Set up checks the steps, the dwell and the minimum as the CLI does', async ({ page }) => {
    await withCurrentRamps([])(page)
    await go(page, RELEASE)
    await trigger(page, 'ramp-setup')
    await expect(layer(page).getByRole('heading', { name: 'Set up ramp' })).toBeVisible()
    // The plan the dialog starts with is valid.
    await expect(field(page, 'Steps')).toHaveValue('1, 5, 25, 100')
    await expect(confirmButton(page)).toContainText('Start ramp')
    await expect(confirmButton(page)).not.toHaveAttribute('aria-disabled', 'true')

    const refuses = async (steps: string, message: string) => {
      await field(page, 'Steps').fill(steps)
      await expect(layer(page).locator('#ramp-steps-error')).toHaveText(message)
      await expect(confirmButton(page)).toBeDisabled()
    }
    await refuses('5, 5, 100', 'Steps must rise: each one above the one before.')
    await refuses('5', 'A ramp needs 2 to 10 steps, not 1.')
    await refuses('5, 120', 'Each step must be a whole percent from 1 to 100.')
    await refuses('5, x', 'Steps must be whole percents separated by commas, such as 1,5,25,100.')
    // The release is at 10%.
    await refuses('5, 10', 'The last step must be above the current 10%.')
    await field(page, 'Steps').fill('5, 25%, 100%')
    await expect(layer(page).locator('#ramp-steps-error')).toHaveCount(0)
    await expect(confirmButton(page)).toBeEnabled()

    await field(page, 'Custom hours').fill('0')
    await expect(layer(page).locator('#ramp-dwell-error')).toHaveText('The dwell must be whole hours, from 1 to 168.')
    await expect(confirmButton(page)).toBeDisabled()
    await field(page, 'Custom hours').fill('169')
    await expect(layer(page).locator('#ramp-dwell-error')).toBeVisible()
    await layer(page).getByRole('button', { name: '6 h', exact: true }).click()
    await expect(field(page, 'Custom hours')).toHaveValue('6')
    await expect(layer(page).locator('#ramp-dwell-error')).toHaveCount(0)

    await layer(page).getByRole('button', { name: 'Advanced' }).click()
    await field(page, 'Minimum launches').fill('19')
    await expect(layer(page).locator('#ramp-min-error')).toHaveText(
      'Minimum launches must be a whole number from 20 to 1,000,000.',
    )
    await expect(confirmButton(page)).toBeDisabled()
    await field(page, 'Minimum launches').fill('80')
    await expect(confirmButton(page)).toBeEnabled()
  })

  test('the caps, the forecast and the placement follow the fields', async ({ page }) => {
    await withCurrentRamps([])(page)
    await go(page, RELEASE)
    await trigger(page, 'ramp-setup')
    const caps = layer(page).locator('[data-slot="ramp-caps"]')
    await expect(caps).toContainText('Failure cap at the end of each dwell')
    await expect(caps).toContainText(/From about [\d,]+ active devices on this build\./)
    // The release is at 10%: the highest step at or below it is 5%, so it stays there.
    await expect(layer(page).locator('[data-slot="estimate"]')).toContainText(/v\d+ stays at 10%, step 2\./)

    const before = await caps.innerText()
    await layer(page).getByRole('button', { name: '6 h', exact: true }).click()
    await expect(layer(page).getByRole('button', { name: '6 h', exact: true })).toHaveAttribute('aria-pressed', 'true')
    expect(await caps.innerText()).not.toBe(before)

    // A first step above the release raises it, with the raise's own estimate.
    await field(page, 'Steps').fill('25, 50, 100')
    await expect(layer(page).locator('[data-slot="estimate"]')).toContainText(/v\d+ goes to 25% now\./)
    await expect(layer(page).locator('[data-slot="estimate"]')).toContainText(
      /Up to about [\d,]+ more devices can get this release on their next launch\./,
    )

    // One hour a step on a 1% step: too few devices to reach the minimum, and the cap can't act in time.
    await field(page, 'Steps').fill('1, 2, 100')
    await field(page, 'Custom hours').fill('1')
    await expect(layer(page).locator('[data-tone="warn"]').first()).toContainText(
      /Step \d+% (may wait|adds no devices)/,
    )
  })

  test('Edit opens with the ramp’s values, and Save waits for a change', async ({ page }) => {
    await withRamp(rampOf({ steps: [5, 10, 25, 100], dwellMinutes: 360, minSample: 80 }), noAlert)(page)
    await go(page, RELEASE)
    await trigger(page, 'ramp-edit')
    await expect(layer(page).getByRole('heading', { name: 'Edit ramp' })).toBeVisible()
    await expect(field(page, 'Steps')).toHaveValue('5, 10, 25, 100')
    await expect(field(page, 'Custom hours')).toHaveValue('6')
    await expect(layer(page).getByRole('button', { name: '6 h', exact: true })).toHaveAttribute('aria-pressed', 'true')
    // A minimum other than the default opens the Advanced field.
    await expect(field(page, 'Minimum launches')).toHaveValue('80')
    await expect(confirmButton(page)).toContainText('Save ramp')
    await expect(confirmButton(page)).toBeDisabled()
    await field(page, 'Custom hours').fill('12')
    await expect(confirmButton(page)).toBeEnabled()
  })

  test('Replace shows the warning about the other ramp, and its button', async ({ page }) => {
    await withCurrentRamps([rampOf({ releaseId: IDS.PREVIOUS, steps: [5, 25, 100], step: 1 })])(page)
    await go(page, RELEASE)
    await trigger(page, 'ramp-setup')
    await expect(layer(page).locator('[data-tone="warn"]').first()).toContainText(
      /v\d+ is on a ramp for this framework id\. Starting this one ends it; v\d+ stays at \d+%\./,
    )
    await expect(confirmButton(page)).toContainText('Replace ramp')
  })
})

test.describe('the routes', () => {
  test('Start: the dialog sends the plan, and the panel appears', async ({ page }) => {
    await go(page, RELEASE)
    await trigger(page, 'ramp-setup')
    const request = page.waitForRequest((r) => r.method() === 'PUT' && r.url().includes(`/releases/${IDS.NEW}/ramp`))
    await confirmButton(page).click()
    expect((await request).postDataJSON()).toEqual({ steps: [1, 5, 25, 100], dwellMinutes: 1440 })
    await expect(toastText(page, 'Ramp started.')).toBeVisible()
    await expect(layer(page)).toHaveCount(0)
    await expect(panel(page)).toContainText('Waiting for the first check, within 15 minutes.')
    const release = await stored(page)
    expect(release.ramp).toMatchObject({ state: 'active', steps: [1, 5, 25, 100], dwellMinutes: 1440 })
    expect(release.rolloutPercent).toBe(10)
  })

  test('Edit: the dialog sends the changed plan and reloads the panel', async ({ page }) => {
    await started(page)
    await page.goto(`${ORIGIN}${RELEASE}`)
    await page.waitForSelector('h1')
    await settle(page)
    await expect(panel(page)).toHaveAttribute('data-ramp', 'active')
    await trigger(page, 'ramp-edit')
    await field(page, 'Custom hours').fill('6')
    const request = page.waitForRequest((r) => r.method() === 'PUT' && r.url().includes(`/releases/${IDS.NEW}/ramp`))
    await confirmButton(page).click()
    expect((await request).postDataJSON()).toMatchObject({ steps: [5, 10, 25, 100], dwellMinutes: 360 })
    await expect(toastText(page, 'Ramp saved.')).toBeVisible()
    expect((await stored(page)).ramp?.dwellMinutes).toBe(360)

    function field(page: Page, label: string) {
      return layer(page).getByLabel(label, { exact: true })
    }
  })

  test('Cancel: the release keeps its percent and state, and the panel says who cancelled', async ({ page }) => {
    await started(page)
    await page.goto(`${ORIGIN}${RELEASE}`)
    await page.waitForSelector('h1')
    await settle(page)
    await trigger(page, 'ramp-cancel')
    await expect(layer(page).getByRole('heading', { name: 'Cancel ramp?' })).toBeVisible()
    await expect(layer(page)).toContainText('stays at 10% and keeps its state. Nothing else changes.')
    const request = page.waitForRequest((r) => r.method() === 'DELETE' && r.url().includes(`/releases/${IDS.NEW}/ramp`))
    await confirmButton(page).click()
    await request
    await expect(toastText(page, 'Ramp cancelled.')).toBeVisible()
    await expect(panel(page)).toHaveAttribute('data-ramp', 'ended')
    await expect(panel(page)).toHaveText(/^Ramp cancelled by Sam Rivera on 5 Dec, 12:00$/)
    const release = await stored(page)
    expect(release).toMatchObject({ rolloutPercent: 10, paused: false })
    expect(release.ramp).toMatchObject({ state: 'ended', endReason: 'cancelled' })
  })

  test('Resume: the release is unpaused, the ramp is active again, and the panel reloads', async ({ page }) => {
    sql(HELD)
    await go(page, RELEASE)
    await expect(panel(page)).toHaveAttribute('data-ramp', 'held')
    await trigger(page, 'ramp-resume')
    await expect(layer(page).getByRole('heading', { name: 'Resume ramp at 10%?' })).toBeVisible()
    await expect(layer(page)).toContainText(/Held at 10%: the failure rate on this step is at least 5\.6%, above 5%\./)
    await expect(layer(page)).toContainText(
      /Unpauses v\d+ at 10% and starts this step again: at least 2 h and 50 launches before 25%\./,
    )
    const request = page.waitForRequest(
      (r) => r.method() === 'POST' && r.url().includes(`/releases/${IDS.NEW}/ramp/resume`),
    )
    await confirmButton(page).click()
    await request
    await expect(toastText(page, 'Ramp resumed.')).toBeVisible()
    await expect(panel(page)).toHaveAttribute('data-ramp', 'active')
    const release = await stored(page)
    expect(release.paused).toBe(false)
    expect(release.ramp?.state).toBe('active')
  })

  test('a viewer sees the ramp actions, disabled', async ({ page }) => {
    await withRamp(rampOf(), noAlert)(page)
    await go(page, RELEASE, 'viewer')
    if (!isPhone(page)) {
      await expect(page.locator('[data-action="ramp-edit"]:visible').first()).toHaveAttribute('aria-disabled', 'true')
    }
  })
})

test.describe('the actions of each state', () => {
  /** The buttons in the page's row at this width. On a phone the bar's button, then the `Actions…` sheet's rows. */
  async function row(page: Page): Promise<string[]> {
    if (!isPhone(page)) {
      return page
        .locator('[data-slot="release-actions"] [data-action]:visible')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-action') as string).filter((id) => id !== 'more'))
    }
    const bar = await page.locator('[data-slot="action-bar"] [data-box="action"]').getAttribute('data-action')
    if (bar !== 'actions') return [bar as string]
    await page.locator('[data-action="actions"]:visible').click()
    const ids = await page
      .locator('[data-action-item]:visible')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-action-item') as string))
    await page.keyboard.press('Escape')
    return ids
  }

  /** What the `…` menu holds. */
  async function menu(page: Page): Promise<string[]> {
    await page.locator('[data-action="more"]:visible').first().click()
    const ids = await page
      .locator('[data-action-item]:visible')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-action-item') as string))
    await page.keyboard.press('Escape')
    return ids
  }

  test('live or paused with no ramp: as today, and Set up ramp… in the menu', async ({ page }) => {
    await withRamp(null, noAlert)(page)
    await go(page, RELEASE)
    if (!isPhone(page)) expect(await row(page)).toEqual(['stop', 'pause', 'raise'])
    expect(await menu(page)).toContain('ramp-setup')
    expect(await menu(page)).not.toContain('ramp-edit')
  })

  test('live, ramp active: stop, pause, Edit ramp…, no primary; Raise and Cancel ramp… in the menu', async ({
    page,
  }) => {
    await withRamp(rampOf(), noAlert)(page)
    await go(page, RELEASE)
    expect(await row(page)).toEqual(['stop', 'pause', 'ramp-edit'])
    expect(await menu(page)).toEqual(expect.arrayContaining(['raise', 'ramp-cancel']))
    expect(await menu(page)).not.toContain('ramp-setup')
    if (!isPhone(page)) {
      // No filled button: the primary is none.
      await expect(page.locator('[data-slot="release-actions"] [data-action="pause"]')).not.toHaveClass(/bg-primary/)
    }
  })

  test('paused, ramp active: stop, raise, unpause; Edit ramp… and Cancel ramp… in the menu', async ({ page }) => {
    await withRamp(rampOf(), (body) => {
      pausedRelease()(body)
    })(page)
    await go(page, RELEASE)
    if (!isPhone(page)) expect(await row(page)).toEqual(['stop', 'raise', 'unpause'])
    expect(await menu(page)).toEqual(expect.arrayContaining(['ramp-edit', 'ramp-cancel']))
  })

  test('paused, ramp held: stop and Resume ramp…, no primary; Unpause (it ends the ramp) and Cancel in the menu', async ({
    page,
  }) => {
    await withRamp(heldRamp(), pausedRelease({ alert: true }))(page)
    await go(page, RELEASE)
    expect(await row(page)).toEqual(['stop', 'ramp-resume'])
    if (isPhone(page)) {
      // With no primary the bar says Actions…, and the sheet holds the row.
      await expect(page.locator('[data-slot="action-bar"] [data-action="actions"]')).toBeVisible()
    } else {
      await expect(page.locator('[data-slot="release-actions"] .bg-primary')).toHaveCount(0)
    }
    await page.locator('[data-action="more"]:visible').first().click()
    await expect(page.locator('[data-action-item="unpause"]')).toContainText('This ends the ramp.')
    await expect(page.locator('[data-action-item="ramp-cancel"]')).toBeVisible()
    await expect(page.locator('[data-action-item="raise"]')).toHaveCount(0)
  })

  test('a running arm has no ramp actions', async ({ page }) => {
    await withRamp(null, (body) => {
      body.release.experimentId = 'x-arms'
      body.release.experimentName = 'checkout'
      noAlert(body)
    })(page)
    await mock(page, '**/v1/dash/experiments?*', {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        experiments: [
          {
            id: 'x-arms',
            appId: 'my-app',
            platform: 'ios',
            channel: 'production',
            frameworkId: FRAMEWORK,
            name: 'checkout',
            state: 'running',
            percent: 20,
            arms: [{ releaseId: IDS.NEW, label: 4, weight: 100, enabled: true, paused: false }],
            outcome: null,
            winnerReleaseId: null,
            createdBy: 'user:u-sam',
            startedAt: '2026-12-05T09:00:00.000Z',
            endedAt: null,
            endedBy: null,
          },
        ],
      }),
    })
    await go(page, RELEASE)
    expect(await menu(page)).not.toContain('ramp-setup')
  })
})

test.describe('the ramp’s words elsewhere', () => {
  test('the other dialogs carry the ramp notes', async ({ page }) => {
    await withRamp(rampOf(), noAlert)(page)
    await go(page, RELEASE)
    await openFromMenu('raise')(page)
    await expect(layer(page)).toContainText(
      /is on a ramp\. Raising by hand moves the ramp to the step at or below the new percent, and that step starts again\./,
    )
    await page.keyboard.press('Escape')
    await expect(layer(page)).toHaveCount(0)
    await trigger(page, 'pause')
    await expect(layer(page)).toContainText('The ramp waits while the release is paused.')
    await page.keyboard.press('Escape')
    await expect(layer(page)).toHaveCount(0)
    await trigger(page, 'stop')
    await expect(layer(page)).toContainText(/This ends v\d+’s ramp at the next check\./)
  })

  test('Unpause on a held ramp says it ends the ramp', async ({ page }) => {
    await withRamp(heldRamp(), pausedRelease())(page)
    await go(page, RELEASE)
    await page.locator('[data-action="more"]:visible').first().click()
    await page.locator('[data-action-item="unpause"]').click()
    await expect(layer(page)).toContainText(
      /Unpausing ends the ramp at the next check; v\d+ stays at 10% and nothing raises it\. To let the ramp move on, resume it instead\./,
    )
  })

  test('Roll back names the ramps it ends', async ({ page }) => {
    await page.route('**/v1/dash/releases?*', async (route) => {
      const response = await route.fetch({ headers: { ...route.request().headers(), 'x-torq-now': NOW } })
      const body = (await response.json()) as { releases: { id: string; ramp?: unknown }[] }
      for (const release of body.releases) if (release.id === IDS.NEW) release.ramp = rampOf()
      await route.fulfill({ response, json: body })
    })
    await go(page, '/p/my-app/ios/production')
    await trigger(page, 'rollback')
    await layer(page)
      .getByRole('radio', { name: /Stop the newest release/ })
      .check()
    await expect(layer(page)).toContainText(/This ends v\d+’s ramp at the next check\./)
  })

  test('the channel table tags a release on a ramp, and a held one', async ({ page }) => {
    let ramp = rampOf()
    await page.route('**/v1/dash/releases?*', async (route) => {
      const response = await route.fetch({ headers: { ...route.request().headers(), 'x-torq-now': NOW } })
      const body = (await response.json()) as { releases: { id: string; ramp?: unknown }[] }
      for (const release of body.releases) if (release.id === IDS.NEW) release.ramp = ramp
      await route.fulfill({ response, json: body })
    })
    await go(page, '/p/my-app/ios/production')
    await expect(page.locator('[data-slot="ramp-tag"]:visible')).toHaveText('ramp 2/4')
    ramp = heldRamp()
    await page.reload()
    await settle(page)
    await expect(page.locator('[data-slot="ramp-tag"]:visible')).toHaveText('ramp held')
    // A ramp that is done has no tag.
    ramp = rampOf({ state: 'done', step: 3, endReason: 'done', reason: null, detail: null })
    await page.reload()
    await settle(page)
    await expect(page.locator('[data-slot="ramp-tag"]')).toHaveCount(0)
  })

  test('the audit rows: the guard, and the ramp sentences', async ({ page }) => {
    const row = (id: number, actor: string, action: string, detail: Record<string, unknown>) => ({
      id,
      at: '2026-12-05T11:45:00.000Z',
      actor,
      actorName: actor.startsWith('user:') ? 'Sam Rivera' : null,
      action,
      target: IDS.NEW,
      channel: 'ios/production',
      label: 4,
      detail,
    })
    await withRamp(rampOf(), noAlert)(page)
    await withAudit([
      row(5, 'guard', 'ramp.held', { reason: 'failure_rate', step: 2, percent: 10 }),
      row(4, 'guard', 'release.rollout', { from: 5, to: 10, ramp: { step: 2, of: 4 } }),
      row(3, 'user:u-sam', 'ramp.started', { steps: [5, 10, 25, 100], dwellMinutes: 120 }),
    ])(page)
    await go(page, RELEASE)
    const audit = page.locator('section', { has: page.getByRole('heading', { name: 'Audit' }) })
    await expect(audit).toContainText('Ramp held at 10%: failure rate')
    await expect(audit).toContainText('Moved to 10% (ramp step 2 of 4)')
    await expect(audit).toContainText('Ramp started: 5% → 10% → 25% → 100%, 2 h a step')
    await expect(audit).toContainText('Ramp guard')
  })

  test('an inbox item of a held ramp: the sentence, the numbers and what to do', async ({ page }) => {
    const item: Item = {
      appId: 'my-app',
      number: 20,
      kind: 'ramp_held',
      severity: 'alert',
      platform: 'ios',
      channel: 'production',
      releaseId: IDS.NEW,
      state: 'open',
      title: 'Ramp held at 10% (step 2 of 4)',
      detail: {
        reason: 'failure_rate',
        step: 2,
        of: 4,
        percent: 10,
        launches: 80,
        failed: 10,
        rate: 0.125,
        lower: 0.056,
        upper: 0.2,
        threshold: 0.05,
        cap: 12,
        comparison: { releaseId: IDS.PREVIOUS, label: 3, n: 1000, failed: 10, verdict: 'higher', points: 11.5 },
        sentence: 'Held at 10%: the failure rate on this step is at least 5.6%, above 5%. The release is paused.',
      },
      firstAt: '2026-12-05T11:45:00.000Z',
      lastAt: '2026-12-05T11:45:00.000Z',
      quietUntil: null,
      autoPausedAt: null,
      assignee: null,
      assigneeName: null,
      tags: [],
      actedBy: null,
      actedAt: null,
    }
    const answer: ItemResponse = { item, tags: [] }
    await mock(page, '**/v1/dash/items/my-app/20', {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(answer),
    })
    await go(page, '/inbox/my-app/20')
    const block = page.locator('[data-slot="ramp-item"]')
    await expect(block).toContainText('Ramp held')
    await expect(block).toContainText('Held at 10%: the failure rate on this step is at least 5.6%, above 5%.')
    await expect(block).toContainText('Resume or cancel the ramp to close this.')
    const numbers = page.locator('[data-slot="item-numbers"]')
    await expect(numbers).toContainText('2 of 4 (10%)')
    await expect(numbers).toContainText('10 of 80')
    await expect(numbers).toContainText('12.5%')
    await expect(numbers).toContainText('Failure cap')
    await expect(numbers).toContainText('v3, 1.0%')
  })

  test('Settings → Checks notes the ramp under two checks', async ({ page }) => {
    await go(page, '/settings/checks')
    await expect(page.locator('[data-kind="failure_rate"] [data-slot="check-note"]')).toHaveText(
      'New ramps start with this threshold and minimum. Ramps check their steps even when this check is off.',
    )
    await expect(page.locator('[data-kind="rollout_waiting"] [data-slot="check-note"]')).toHaveText(
      'Releases on a ramp get a ramp reminder instead, a day after a step’s dwell ends.',
    )
    await expect(page.locator('[data-kind="regression"] [data-slot="check-note"]')).toHaveCount(0)
  })
})
