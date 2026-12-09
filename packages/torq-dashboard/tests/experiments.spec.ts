/**
 * Experiments in the console (docs/designs/experiments.md, Console screens; docs/designs/dashboard.md, Screens → Channel,
 * Experiment): Start from the channel page, the Experiment screen, Raise, End with a winner and with none, the Roll back
 * dialog during an experiment, and a 409. They write to the fixture's database, so each test starts from `resetDb()` with
 * three stopped arms, v5, v6 and v7, newer than the fixture's releases on ios/production. The outside release is v4.
 */
import { expect, test, type Page } from '@playwright/test'
import { FRAMEWORK } from './fixtures/seed'
import { resetDb, sql } from './fixtures/reset'
import { IDS, NOW, ORIGIN, fixClock, layer, settle, signIn, trigger } from './screens'

const A = '01JK0AAAAAAAAAAAAAAAAAAAAA'
const B = '01JK0BBBBBBBBBBBBBBBBBBBBB'
const C = '01JK0CCCCCCCCCCCCCCCCCCCCC'
const ARMS = [A, B, C]
const list = ARMS.map((id) => `'${id}'`).join(', ')

/** Three stopped releases that no device has run, as `torq publish --stopped` leaves them. */
const arms = ARMS.map(
  (id, i) =>
    `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256, bundle_size, rollout_percent, enabled, message, created_at) ` +
    `VALUES ('${id}', 'my-app', 'ios', 'production', '${FRAMEWORK}', '{"v":1}', 'c2ln', '${'b'.repeat(64)}', 1258291, 1, 0, ${
      ["'Checkout, control'", "'Checkout, new screen'", "'Checkout, new copy'"][i]
    }, '2026-12-05T${String(8 + i).padStart(2, '0')}:00:00.000Z');`,
).join('\n')

const wipe = [
  `DELETE FROM stats WHERE release_id IN (${list});`,
  `DELETE FROM experiments;`,
  `UPDATE releases SET experiment_id = NULL, arm_lo = NULL, arm_hi = NULL;`,
  `DELETE FROM releases WHERE id IN (${list});`,
  `UPDATE binaries SET min_seq = 1;`,
].join('\n')

/** What the arms did on the fixed day: v6 fails far more often than v5 and throws more JavaScript errors. */
const stats = [
  [A, 'downloaded', '', 500],
  [A, 'applied', '', 400],
  [A, 'failed', 'js_error', 2],
  [A, 'active', '', 900],
  [B, 'downloaded', '', 500],
  [B, 'applied', '', 360],
  [B, 'failed', 'js_error', 30],
  [B, 'failed', 'not_marked', 10],
  [B, 'js_error', '', 20],
  [B, 'active', '', 800],
]
  .map(
    ([id, event, reason, count]) =>
      `INSERT INTO stats (release_id, day, event, reason, count) VALUES ('${id}', '2026-12-05', '${event}', '${reason}', ${count});`,
  )
  .join('\n')

const headers = { 'x-torq': '1', 'x-torq-now': NOW, origin: ORIGIN, 'content-type': 'application/json' }

async function go(page: Page, path: string, role: 'owner' | 'viewer' = 'owner'): Promise<void> {
  await fixClock(page.context())
  await signIn(page.context(), role)
  await page.goto(`${ORIGIN}${path}`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
}

/** Starts checkout on v5 and v6 at 20%, behind the page's back, and returns the experiment's id. */
async function started(page: Page, body: Record<string, unknown> = {}): Promise<string> {
  await fixClock(page.context())
  await signIn(page.context(), 'owner')
  const response = await page.request.post(`${ORIGIN}/v1/dash/experiments`, {
    headers,
    data: {
      appId: 'my-app',
      platform: 'ios',
      channel: 'production',
      name: 'checkout',
      arms: [A, B],
      percent: 20,
      ...body,
    },
  })
  expect(response.ok(), await response.text()).toBe(true)
  return ((await response.json()) as { experiment: { id: string } }).experiment.id
}

async function stored(page: Page, id: string) {
  const response = await page.request.get(`${ORIGIN}/v1/dash/experiments/${id}`, { headers })
  return ((await response.json()) as { experiment: { state: string; percent: number; outcome: string | null } })
    .experiment
}

async function release(page: Page, id: string) {
  const response = await page.request.get(`${ORIGIN}/v1/dash/releases/${id}?days=7`, { headers })
  return ((await response.json()) as { release: { enabled: boolean; paused: boolean; rolloutPercent: number } }).release
}

const confirmButton = (page: Page) => layer(page).locator('[data-slot="confirm"]')
const toastText = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text })
const CHANNEL = '/p/my-app/ios/production'

test.beforeEach(() => resetDb(`${wipe}\n${arms}`))
test.afterAll(() => resetDb(wipe))

test.describe('Start', () => {
  test('lists the stopped releases no device has run, and starts with an even split', async ({ page }) => {
    await go(page, CHANNEL)
    await trigger(page, 'start-experiment')
    await expect(layer(page).getByRole('heading', { name: 'Start experiment' })).toBeVisible()
    // The three arms and the fixture's old stopped release (nothing has run it); a live release is never offered.
    await expect(layer(page).locator('[data-arm]')).toHaveCount(4)
    await expect(layer(page).locator('[data-arm]').first()).toHaveAttribute('data-arm', IDS.STOPPED)
    await expect(layer(page).locator(`[data-arm="${IDS.NEW}"]`)).toHaveCount(0)
    await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')

    await layer(page).locator(`#arm-${A}`).click()
    await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')
    await layer(page).locator(`#arm-${B}`).click()
    await expect(layer(page).getByLabel('Weight of v5')).toHaveValue('50')
    await expect(layer(page).getByLabel('Weight of v6')).toHaveValue('50')
    // Three arms: the remainder goes to the first. Unpicking the third goes back to 50, 50.
    await layer(page).locator(`#arm-${C}`).click()
    await expect(layer(page).getByLabel('Weight of v5')).toHaveValue('34')
    await expect(layer(page).getByLabel('Weight of v7')).toHaveValue('33')
    await layer(page).locator(`#arm-${C}`).click()
    await expect(layer(page).getByLabel('Weight of v5')).toHaveValue('50')

    // Weights that don't add up keep Start off.
    await layer(page).getByLabel('Name', { exact: true }).fill('checkout')
    await layer(page).getByLabel('Percent of devices').fill('20')
    await expect(confirmButton(page)).not.toHaveAttribute('aria-disabled', 'true')
    await layer(page).getByLabel('Weight of v5').fill('60')
    await expect(layer(page).locator('[data-slot="weights-note"]')).toHaveText(
      'Weights add up to 110. They must add up to 100.',
    )
    await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')
    await layer(page).getByLabel('Weight of v5').fill('50')
    // A bad name, and a percent out of range, say so.
    await layer(page).getByLabel('Name', { exact: true }).fill('Bad Name')
    await expect(layer(page)).toContainText('Use 1 to 40 characters')
    await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')
    await layer(page).getByLabel('Name', { exact: true }).fill('checkout')
    await layer(page).getByLabel('Percent of devices').fill('101')
    await expect(layer(page)).toContainText('Enter a whole number from 1 to 100.')
    await layer(page).getByLabel('Percent of devices').fill('20')

    await confirmButton(page).click()
    await expect(toastText(page, 'Started experiment checkout.')).toBeVisible()
    await expect(layer(page)).toHaveCount(0)

    // The row sits above the release table, and the arms carry the tag.
    const row = page.locator('[data-slot="running-experiments"]')
    await expect(row).toContainText('Experiment checkout')
    await expect(row).toContainText('Running')
    await expect(row).toContainText('20%')
    await expect(row).toContainText('v5 50% / v6 50%')
    await expect(page.locator('[data-slot="arm-tag"]:visible')).toHaveCount(2)
    await expect(page.locator('[data-slot="arm-tag"]:visible').first()).toContainText('Arm of checkout')
    const stored = await page.request.get(
      `${ORIGIN}/v1/dash/experiments?appId=my-app&platform=ios&channel=production`,
      {
        headers,
      },
    )
    const { experiments } = (await stored.json()) as {
      experiments: { name: string; percent: number; arms: { weight: number }[] }[]
    }
    expect(experiments.map((e) => [e.name, e.percent, e.arms.map((a) => a.weight)])).toEqual([
      ['checkout', 20, [50, 50]],
    ])
  })

  test('shows the server’s warning after starting, when a store build was first seen between the arms', async ({
    page,
  }) => {
    sql(
      `UPDATE binaries SET min_seq = (SELECT seq FROM releases WHERE id = '${A}') WHERE app_id = 'my-app' AND platform = 'ios' AND binary_version = '2.3.0/41';`,
    )
    await go(page, CHANNEL)
    await trigger(page, 'start-experiment')
    await layer(page).locator(`#arm-${A}`).click()
    await layer(page).locator(`#arm-${B}`).click()
    await layer(page).getByLabel('Name', { exact: true }).fill('checkout')
    await confirmButton(page).click()
    await expect(layer(page).getByRole('heading', { name: 'Experiment started' })).toBeVisible()
    await expect(layer(page).locator('[data-slot="start-warning"]')).toContainText('first seen after v5 was published')
    await confirmButton(page).click()
    await expect(toastText(page, 'Started experiment checkout.')).toBeVisible()
  })

  test('with no stopped release to start from, the dialog says how to publish one', async ({ page }) => {
    sql(`UPDATE releases SET enabled = 1 WHERE id IN (${list}, '${IDS.STOPPED}');`)
    await go(page, CHANNEL)
    await trigger(page, 'start-experiment')
    await expect(layer(page).locator('[data-slot="start-none"]')).toContainText('No release to start with')
    await expect(layer(page).locator('[data-slot="start-none"]')).toContainText('torq publish --stopped')
    await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')
  })

  test('a viewer sees the button off', async ({ page }) => {
    await go(page, CHANNEL, 'viewer')
    await expect(page.locator('[data-action="start-experiment"]:visible')).toHaveAttribute('aria-disabled', 'true')
  })
})

test.describe('the Experiment screen', () => {
  test('shows the share of devices, a column for each arm, the verdict and the charts', async ({ page }) => {
    const id = await started(page)
    sql(stats)
    await go(page, `/x/${id}`)
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Experiment')
    await expect(page.getByRole('heading', { level: 1 })).toContainText('checkout')
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Running')
    const summary = page.locator('[data-slot="experiment-summary"]')
    await expect(summary).toContainText('20%')
    await expect(summary.getByRole('meter')).toHaveAttribute('aria-valuenow', '20')
    await expect(summary).toContainText('Devices outside the experiment run v4')

    const panel = page.locator('[data-slot="arms-panel"]')
    await expect(panel.getByRole('columnheader')).toHaveCount(2)
    await expect(panel.getByRole('row', { name: /^Launches/ })).toContainText('402')
    await expect(panel.getByRole('row', { name: /^Launches/ })).toContainText('400')
    await expect(panel.getByRole('row', { name: /^Failure rate/ })).toContainText('0.5%')
    await expect(panel.getByRole('row', { name: /^Failure rate/ })).toContainText('10.0%')
    await expect(panel.getByRole('row', { name: /^JavaScript errors per 1,000/ })).toContainText('0.0')
    await expect(panel.getByRole('row', { name: /^JavaScript errors per 1,000/ })).toContainText('25.0')
    await expect(panel.getByRole('row', { name: /^Not marked healthy/ })).toContainText('10')
    await expect(page.locator('[data-slot="verdict"]')).toHaveText('v6 fails more often than v5: 9.5 points higher.')
    // Even downloads: the check ran and found nothing to say.
    await expect(page.locator('[data-slot="split-uneven"], [data-slot="split-note"]')).toHaveCount(0)
    await expect(page.locator('[data-slot="experiment-charts"] canvas')).toHaveCount(3)
  })

  test('a paused arm stops the split check and cannot be picked to win', async ({ page }) => {
    const id = await started(page)
    sql(stats)
    const paused = await page.request.patch(`${ORIGIN}/v1/dash/releases/${A}`, { headers, data: { paused: true } })
    expect(paused.ok()).toBe(true)
    await go(page, `/x/${id}`)
    await expect(page.locator('[data-slot="split-note"]')).toHaveText('Split check not run: v5 is paused.')
    await expect(page.locator('[data-slot="verdict"]')).toHaveCount(1)
    await trigger(page, 'end-experiment')
    await expect(layer(page).locator(`#end-${A}`)).toBeDisabled()
    await expect(layer(page)).toContainText('v5 is paused. Unpause it from its Release page to pick it.')
    await expect(layer(page).locator(`#end-${B}`)).toBeEnabled()
  })

  test('numbers show "—" where nothing has run', async ({ page }) => {
    const id = await started(page)
    await go(page, `/x/${id}`)
    const panel = page.locator('[data-slot="arms-panel"]')
    await expect(panel.getByRole('row', { name: /^Failure rate/ })).toContainText('—')
    await expect(panel.getByRole('row', { name: /^JavaScript errors per 1,000/ })).toContainText('—')
    await expect(page.locator('[data-slot="verdict"]')).toHaveText('Too few launches on v6 to compare (0 of 20).')
    await expect(page.locator('[data-slot="split-note"]')).toHaveText('Split check not run: too few downloads yet.')
  })

  test('says so for an experiment that is not there', async ({ page }) => {
    await go(page, '/x/nothing-here')
    await expect(page.getByRole('heading', { name: 'Nothing at this address' })).toBeVisible()
  })

  test('the arms’ release pages carry the tag and have no Raise', async ({ page }) => {
    await started(page)
    await go(page, `/r/${A}`)
    await expect(page.locator('h1 [data-slot="arm-tag"]')).toContainText('Arm of checkout')
    await expect(page.locator('[data-action="pause"]').first()).toBeAttached()
    await expect(page.locator('[data-action="raise"]')).toHaveCount(0)
    await page.locator('h1 [data-slot="arm-tag"]').click()
    await expect(page).toHaveURL(/\/x\//)
    await settle(page)
    // A release that is not an arm keeps its Raise (with its alert resolved, Raise is a button of the row).
    sql(`UPDATE items SET state = 'resolved' WHERE app_id = 'my-app' AND number = 12;`)
    await page.goto(`${ORIGIN}/r/${IDS.NEW}`)
    await page.waitForSelector('h1')
    await expect(page.locator('[data-action="raise"]').first()).toBeAttached()
  })
})

test.describe('Raise and End', () => {
  test('Raise refuses a percent that is not above the current one, then raises', async ({ page }) => {
    const id = await started(page)
    await go(page, `/x/${id}`)
    await trigger(page, 'raise-experiment')
    await expect(layer(page).getByRole('heading', { name: 'Raise experiment' })).toBeVisible()
    await expect(layer(page)).toContainText('Now 20%. An experiment only goes up.')
    await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')
    for (const lower of ['10', '20']) {
      await layer(page).getByLabel('Percent').fill(lower)
      await expect(layer(page)).toContainText('Enter a whole number above 20, up to 100.')
      await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')
    }
    await layer(page).getByLabel('Percent').fill('50')
    await expect(confirmButton(page)).toContainText('Raise to 50%')
    await confirmButton(page).click()
    await expect(toastText(page, 'Raised the experiment to 50%.')).toBeVisible()
    await expect(page.locator('[data-slot="experiment-summary"]').getByRole('meter')).toHaveAttribute(
      'aria-valuenow',
      '50',
    )
    expect((await stored(page, id)).percent).toBe(50)
    expect((await release(page, A)).rolloutPercent).toBe(50)
    expect((await release(page, B)).rolloutPercent).toBe(50)
  })

  test('End with a winner: the other arm is stopped and the experiment is past', async ({ page }) => {
    const id = await started(page)
    await go(page, `/x/${id}`)
    await trigger(page, 'end-experiment')
    await expect(confirmButton(page)).toHaveAttribute('aria-disabled', 'true')
    await layer(page).locator(`#end-${B}`).click()
    await expect(layer(page).locator('[data-slot="end-sentence"]')).toHaveText(
      'v6 takes over v5’s devices and stays at 20%. Raise it from its Release page.',
    )
    await expect(confirmButton(page)).toContainText('End with v6 as winner')
    await confirmButton(page).click()
    await expect(toastText(page, 'Ended checkout. v6 is the winner.')).toBeVisible()
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Ended')
    await expect(page.locator('[data-slot="experiment-summary"]')).toContainText('Ended with v6 as the winner.')
    await expect(page.locator('[data-action="end-experiment"]')).toHaveCount(0)
    await expect(page.locator('[data-action="raise-experiment"]')).toHaveCount(0)
    expect(await stored(page, id)).toMatchObject({ state: 'ended', outcome: 'winner' })
    expect((await release(page, A)).enabled).toBe(false)
    expect((await release(page, B)).enabled).toBe(true)

    // On the channel page it is under Past experiments, and the arm has no Raise-less tag problem: the tag stays.
    await page.goto(`${ORIGIN}${CHANNEL}`)
    await page.waitForSelector('h1')
    await expect(page.locator('[data-slot="running-experiments"]')).toHaveCount(0)
    await page.getByRole('button', { name: /Past experiments/ }).click()
    await expect(page.locator('#past-experiments-list')).toContainText('checkout')
    await expect(page.locator('#past-experiments-list')).toContainText('Winner v6')
  })

  test('End with no winner stops every arm and sends devices back to the outside release', async ({ page }) => {
    const id = await started(page)
    await go(page, `/x/${id}`)
    await trigger(page, 'end-experiment')
    await layer(page).locator('#end-none').click()
    await expect(layer(page).locator('[data-slot="end-sentence"]')).toHaveText(
      'Both arms are stopped. Their devices go back to v4.',
    )
    await expect(confirmButton(page)).toContainText('End with no winner')
    await confirmButton(page).click()
    await expect(toastText(page, 'Ended checkout with no winner.')).toBeVisible()
    await expect(page.locator('[data-slot="experiment-summary"]')).toContainText('Ended with no winner.')
    expect(await stored(page, id)).toMatchObject({ state: 'ended', outcome: 'none' })
    expect((await release(page, A)).enabled).toBe(false)
    expect((await release(page, B)).enabled).toBe(false)
    await page.goto(`${ORIGIN}${CHANNEL}`)
    await page.waitForSelector('h1')
    await page.getByRole('button', { name: /Past experiments/ }).click()
    await expect(page.locator('#past-experiments-list')).toContainText('No winner')
  })

  test('the audit log words each step and links the experiment', async ({ page }) => {
    const id = await started(page)
    await page.request.post(`${ORIGIN}/v1/dash/experiments/${id}/raise`, { headers, data: { percent: 40 } })
    await page.request.post(`${ORIGIN}/v1/dash/experiments/${id}/end`, { headers, data: { winner: B } })
    await go(page, `/settings/audit?target=${id}`)
    const log = page.getByRole('region', { name: 'Audit log' })
    await expect(log).toContainText('Started experiment checkout')
    await expect(log).toContainText('Raised an experiment 20% → 40%')
    await expect(log).toContainText('Ended experiment checkout with a winner')
    await expect(log.getByRole('link', { name: /^[\w-]{8}…$/ }).first()).toHaveAttribute('href', `/x/${id}`)
  })
})

test.describe('Roll back during an experiment', () => {
  test('the first option stops the experiment, and the others name the experiments they end', async ({ page }) => {
    const id = await started(page)
    await go(page, CHANNEL)
    await trigger(page, 'rollback')
    const first = layer(page).locator('label[for="rollback-newest"]')
    await expect(first).toContainText('Stop experiment checkout (v5, v6)')
    await expect(first).toContainText('Stops v5 and v6 and ends experiment checkout. Their devices go back to v4.')
    await expect(layer(page).locator('label[for="rollback-store"]')).toContainText('Also ends experiment checkout.')
    await layer(page).locator('#rollback-newest').click()
    await expect(confirmButton(page)).toContainText('Stop experiment checkout')
    // The arms are newer than the day the counts are for, so there is no count and the channel is typed.
    await layer(page).locator('#type-to-confirm').fill('ios/production')
    await confirmButton(page).click()
    await expect(toastText(page, 'Stopped experiment checkout.')).toBeVisible()
    expect(await stored(page, id)).toMatchObject({ state: 'ended', outcome: 'none' })
    expect((await release(page, A)).enabled).toBe(false)
    expect((await release(page, B)).enabled).toBe(false)
    // One request, and it is on the log as a rollback.
    await go(page, `/settings/audit?target=${id}`)
    await expect(page.getByRole('region', { name: 'Audit log' })).toContainText(
      'Ended experiment checkout by a rollback',
    )
  })

  test('rolling back to a point names the experiment it ended, from the server’s answer', async ({ page }) => {
    const id = await started(page)
    await go(page, CHANNEL)
    await trigger(page, 'rollback')
    await layer(page).locator('#rollback-specific').click()
    await layer(page)
      .getByLabel('Release to roll back to')
      .selectOption({ label: `${'01JF8K3P'}… v3 · Faster search` })
    await expect(layer(page).locator('label[for="rollback-specific"]')).toContainText('Also ends experiment checkout.')
    await layer(page).locator('#type-to-confirm').fill('ios/production')
    await confirmButton(page).click()
    await expect(toastText(page, /Rolled back to v3\. Ended experiment checkout\./)).toBeVisible()
    expect(await stored(page, id)).toMatchObject({ state: 'ended', outcome: 'none' })
  })

  test('without an experiment the dialog is as it was', async ({ page }) => {
    await go(page, CHANNEL)
    await trigger(page, 'rollback')
    await expect(layer(page).locator('label[for="rollback-newest"]')).toContainText('Stop the newest release')
    await expect(layer(page)).not.toContainText('experiment')
  })
})

test.describe('a 409', () => {
  const old = {
    error: 'conflict',
    message: 'The device Worker is older than this console. Run `torq deploy` first.',
  }

  test('on Start shows the server’s message, closes the dialog and starts nothing', async ({ page }) => {
    await page.route('**/v1/dash/experiments', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify(old) })
        : route.continue(),
    )
    await go(page, CHANNEL)
    await trigger(page, 'start-experiment')
    await layer(page).locator(`#arm-${A}`).click()
    await layer(page).locator(`#arm-${B}`).click()
    await layer(page).getByLabel('Name', { exact: true }).fill('checkout')
    await confirmButton(page).click()
    await expect(
      toastText(page, 'The device Worker is older than this console. Run `torq deploy` first.'),
    ).toBeVisible()
    await expect(layer(page)).toHaveCount(0)
    await expect(page.locator('[data-slot="running-experiments"]')).toHaveCount(0)
  })

  test('on End shows the server’s message and loads the experiment again', async ({ page }) => {
    const id = await started(page)
    await page.route(`**/v1/dash/experiments/${id}/end`, (route) =>
      route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'conflict', message: 'experiment checkout changed; reload and try again' }),
      }),
    )
    await go(page, `/x/${id}`)
    await trigger(page, 'end-experiment')
    await layer(page).locator('#end-none').click()
    const reload = page.waitForRequest((r) => r.url().includes(`/v1/dash/experiments/${id}`) && r.method() === 'GET')
    await confirmButton(page).click()
    await expect(toastText(page, 'Experiment checkout changed; reload and try again.')).toBeVisible()
    await reload
    await expect(layer(page)).toHaveCount(0)
    expect((await stored(page, id)).state).toBe('running')
  })
})
