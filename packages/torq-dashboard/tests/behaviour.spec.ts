import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, type Page } from '@playwright/test'
import { summarize, type InsightsRow, type ReleaseResponse } from 'torq-protocol'
import { failureAxis } from '../src/lib/chart-math'
import { dayRate, lastDays } from '../src/lib/series'
import { resetDb } from './fixtures/reset'
import { SCREENS_WORK } from './work'
import { IDS, NOW, ORIGIN, fixClock, open, patchMe, settle, signIn, SCREENS } from './screens'

const screen = (name: string) => SCREENS.find((s) => s.name === name)!
/** The screen without its `before`: a test that patches the release answer itself must not meet the alert patch. */
const plain = (name: string) => ({ ...screen(name), before: undefined })

/** Answers the release request with the real answer, changed by `change`. Returns what the server said. */
async function patchRelease(page: Page, id: string, change: (body: ReleaseResponse) => void): Promise<void> {
  await page.route(`**/v1/dash/releases/${id}?*`, async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'x-torq-now': NOW } })
    const body = (await response.json()) as ReleaseResponse
    change(body)
    await route.fulfill({ response, json: body })
  })
}

const counts = (f: number, n: number) => ({ applied: n - f, failed: f })

test('a new release reads "No count yet"', async ({ page }) => {
  await open(page, screen('release-no-count'))
  const tiles = page.locator('[data-slot="tile"]')
  await expect(tiles.filter({ hasText: 'Adoption' })).toContainText('No count yet')
  await expect(tiles.filter({ hasText: 'Active devices' })).toContainText('No count yet')
  await expect(tiles.filter({ hasText: 'Failure rate' })).toContainText('No count yet')
})

test('the Details list names the framework: React Native from the manifest, NitroUI when it says nothing', async ({
  page,
}) => {
  await open(page, screen('release-react-native'))
  const row = page.locator('dl > div').filter({ has: page.getByText('Framework', { exact: true }) })
  await expect(row).toContainText('React Native')
  await open(page, screen('release'))
  await expect(row).toContainText('NitroUI')
})

test('a registered build no device has launched reads "Not launched yet", and the Store build row ignores it', async ({
  page,
}) => {
  await open(page, screen('channel'))
  // The table on a desktop, the cards on a phone: only one of them is visible.
  const visible = (text: string) => page.getByText(text).locator('visible=true')
  await expect(visible('Not launched yet')).toBeVisible()
  await expect(visible('Registered 4 Dec')).toBeVisible()
  // The version shows once, in the table or card. The Store build row names the newest build a device launched.
  await expect(visible('2.4.0/45')).toHaveCount(1)
  await expect(visible('2.3.0/41')).toHaveCount(2)
})

test('the alert strip says how long the alert has been open, on every width', async ({ page }) => {
  // Alert #12 opened at 11:46 and the fixed clock reads 12:00.
  await open(page, screen('release'))
  const strip = page.getByRole('link', { name: /Alert #12/ })
  await expect(strip).toContainText('Open · 14 min.')
  await expect(strip).not.toContainText('ago')
})

test('the release page shows the numbers `torq insights --days 14 --json` computes', async ({ page }) => {
  // The same rows the admin API selects for `torq insights`, read from the fixture's database, through the same
  // `summarize` the CLI uses, with the clock fixed to the tests' clock.
  const work = join(SCREENS_WORK, 'server')
  const wrangler = fileURLToPath(new URL('../../torq-server/node_modules/.bin/wrangler', import.meta.url))
  const since = new Date(Date.parse(NOW) - 13 * 86_400_000).toISOString().slice(0, 10)
  const sql =
    `SELECT release_id AS releaseId, day, event, reason, count FROM stats WHERE day >= '${since}' AND ` +
    `(release_id = 'embedded:my-app:ios:production' OR release_id IN ` +
    `(SELECT id FROM releases WHERE app_id = 'my-app' AND platform = 'ios' AND channel = 'production'))`
  const out = execFileSync(
    wrangler,
    [
      'd1',
      'execute',
      'DB',
      '--local',
      '--persist-to',
      join(work, 'state'),
      '-c',
      'device.jsonc',
      '--json',
      '--command',
      sql,
    ],
    { cwd: work, encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_COLOR: '1' } },
  )
  const rows = (JSON.parse(out) as { results: InsightsRow[] }[])[0]!.results
  const summary = summarize(rows, new Date(NOW)).find((s) => s.releaseId === IDS.NEW)!

  await open(page, screen('release'))
  const tile = (label: string) =>
    page.locator('[data-slot="tile"]').filter({ has: page.getByText(label, { exact: true }) })
  await expect(tile('Failure rate')).toContainText(`${(summary.failureRate! * 100).toFixed(1)}%`)
  await expect(tile('Adoption')).toContainText(`${summary.adoptionPercent!.toFixed(1)}%`)
  const active = rows.filter((r) => r.releaseId === IDS.NEW && r.day === summary.adoptionDay && r.event === 'active')
  await expect(tile('Active devices')).toContainText(String(active.reduce((n, r) => n + r.count, 0)))
  // The channel page's table agrees with the same summary.
  await page.goto(`${ORIGIN}/p/my-app/ios/production`)
  await settle(page)
  // A table row on a desktop, a card on a phone.
  const row = page
    .getByRole('row', { name: /^01JG8Q2M/ })
    .or(page.getByRole('listitem').filter({ hasText: /^01JG8Q2M/ }))
  await expect(row).toContainText(`${summary.adoptionPercent!.toFixed(1)}%`)
})

// The comparison table (docs/designs/dashboard.md, Numbers the console shows), each row on fixed counts.
const CASES: { name: string; own: [number, number]; previous: [number, number] | null; text: string | null }[] = [
  { name: 'higher', own: [31, 508], previous: [22, 5512], text: '5.7 points higher than 01JF8K3P…' },
  { name: 'lower', own: [4, 1000], previous: [120, 1000], text: '11.6 points lower than 01JF8K3P…' },
  { name: 'no clear difference', own: [5, 100], previous: [4, 100], text: 'No clear difference from 01JF8K3P…' },
  {
    name: 'too few on the previous release',
    own: [31, 508],
    previous: [1, 10],
    text: 'Too few launches on 01JF8K3P… to compare',
  },
  { name: 'no previous release', own: [31, 508], previous: null, text: null },
  { name: 'a small sample of its own', own: [3, 11], previous: [22, 5512], text: null },
]

for (const c of CASES) {
  test(`the failure rate comparison: ${c.name}`, async ({ page }) => {
    await patchRelease(page, IDS.NEW, (body) => {
      Object.assign(body.summary, counts(...c.own), { incompatible: 0 })
      if (c.previous === null) body.previous = null
      else if (body.previous) Object.assign(body.previous.summary, counts(...c.previous), { incompatible: 0 })
    })
    await open(page, plain('release'))
    const tile = page.locator('[data-slot="tile"]').filter({ hasText: 'Failure rate' })
    if (c.text === null) {
      await expect(tile).not.toContainText(/points (higher|lower)|No clear difference|Too few launches/)
    } else {
      await expect(tile.locator('p')).toHaveText(c.text)
      // The words "points higher" or "lower" carry the label with the previous release's own rate (the spec's example).
      if (/points/.test(c.text))
        await expect(tile.locator('p')).toHaveAttribute('aria-label', /release 01JF8K3P, which is at/)
    }
    // The tile keeps its height whether or not the line is there.
    expect((await tile.boundingBox())!.height).toBeGreaterThanOrEqual(116)
  })
}

test('the failure-rate chart reaches the previous release and its y maximum follows the rules', async ({ page }) => {
  let body: ReleaseResponse | undefined
  const labels = async () => page.locator('[data-chart="failure"] .chart-ylabel').allTextContents()
  const expected = (previous: number | null) => {
    const rates = lastDays(body!.days, 7).map(dayRate)
    const axis = failureAxis({
      threshold: null,
      rates: rates.map((r) => r.rate ?? 0),
      uppers: rates.map((r) => r.upper ?? 0),
      previous,
    })
    return ['0', ...axis.ticks.map((t) => `${t}%`)]
  }

  // With the previous release at 0.4% the line is under every other term, so it changes nothing.
  await patchRelease(page, IDS.NEW, (b) => (body = b))
  await open(page, plain('release'))
  await expect(page.locator('a.chart-key[data-kind="previous"]')).toContainText('Previous release 01JF8K3P')
  expect(await labels()).toEqual(expected(0.4))

  // With it at 12% it is the largest term, and the axis grows to hold 1.2 times that.
  await patchRelease(page, IDS.NEW, (b) => {
    body = b
    Object.assign(b.previous!.summary, counts(120, 1000), { incompatible: 0 })
  })
  await page.reload()
  await settle(page)
  expect(await labels()).toEqual(expected(12))
  expect((await labels()).length).toBeGreaterThanOrEqual(2)
})

test('a release whose open alert the inbox already knows keeps the strip’s place while it loads', async ({
  page,
  context,
}, info) => {
  test.skip(info.project.name.includes('phone'), 'the release link sits in the split view, from 1,024 px')
  resetDb()
  await fixClock(context)
  await signIn(context, 'owner')
  // The inbox's lists arrive at once and know of alert #12 on the newest release. The release itself is slow, so the
  // release page opens before its own answer (the split view asked for it too, and that answer isn't back either).
  await page.route('**/v1/dash/releases/**', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 2500))
    await route.continue()
  })
  await page.goto(`${ORIGIN}/inbox`)
  await page.locator(`a[href="/r/${IDS.NEW}"]`).first().click()
  await page.waitForSelector('[data-slot="alert-strip-skeleton"]', { timeout: 10_000 })
  await page.waitForSelector('[data-stable="tiles"] [aria-hidden="true"]', { timeout: 10_000 })
  const before = await page.locator('[data-stable="tiles"]').boundingBox()
  await settle(page)
  await expect(page.getByRole('link', { name: /Alert #12/ })).toBeVisible()
  await expect(page.locator('[data-slot="alert-strip-skeleton"]')).toHaveCount(0)
  expect(await page.locator('[data-stable="tiles"]').boundingBox()).toEqual(before)
})

test('a viewer sees Passkeys, Tokens, Audit and Deployment, and Settings opens on the first', async ({
  page,
  context,
}) => {
  await fixClock(context)
  await signIn(context, 'viewer')
  await page.goto(`${ORIGIN}/settings`)
  await settle(page)
  await expect(page).toHaveURL(/\/settings\/passkeys$/)
  if (await page.getByRole('navigation', { name: 'Settings sections' }).isVisible()) {
    await expect(page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link')).toHaveText([
      'Passkeys',
      'Tokens',
      'Audit',
      'Deployment',
    ])
  } else {
    await expect(page.getByLabel('Settings sections').locator('option')).toHaveText([
      'Passkeys',
      'Tokens',
      'Audit',
      'Deployment',
    ])
  }
  await page.goto(`${ORIGIN}/settings/deployment`)
  await settle(page)
  await expect(page.getByText('Console version')).toBeVisible()
})

test.describe('the device Worker row and the Server outdated check, by target', () => {
  const deviceRow = (page: Page) => page.locator('dt', { hasText: 'Device Worker version' }).locator('..')
  const outdated = (page: Page) => page.locator('[data-kind="server_outdated"]')
  const critical = (page: Page) => deviceRow(page).locator('.text-crit-icon')

  test('Docker: the row says one process serves both, with no triangle, and the check line says it is not used', async ({
    page,
  }) => {
    await open(page, screen('settings-deployment-docker'))
    await expect(deviceRow(page)).toContainText('Same process as the console')
    await expect(deviceRow(page)).not.toContainText('Not reachable')
    await expect(critical(page)).toHaveCount(0)
    await page.goto(`${ORIGIN}/settings/checks`)
    await settle(page)
    await expect(outdated(page)).toContainText('Not used on Docker: one process serves both.')
    await expect(outdated(page)).not.toContainText('Alerts when the device Worker is older than the console.')
  })

  test('Cloudflare: a device Worker that can not be reached still reads Not reachable, with the triangle', async ({
    page,
  }) => {
    await patchMe(page, (body) => {
      body.deployment.target = 'cloudflare'
      body.deviceWorker = null
    })
    await open(page, plain('settings-deployment'))
    await expect(deviceRow(page)).toContainText('Not reachable')
    await expect(deviceRow(page)).not.toContainText('Same process as the console')
    await expect(critical(page)).toHaveCount(1)
    await page.goto(`${ORIGIN}/settings/checks`)
    await settle(page)
    await expect(outdated(page)).toContainText('Alerts when the device Worker is older than the console.')
  })

  test('an older server, with no target, is Cloudflare', async ({ page }) => {
    await patchMe(page, (body) => {
      delete body.deployment.target
      body.deviceWorker = null
    })
    await open(page, plain('settings-deployment'))
    await expect(deviceRow(page)).toContainText('Not reachable')
    await expect(critical(page)).toHaveCount(1)
    await page.goto(`${ORIGIN}/settings/checks`)
    await settle(page)
    await expect(outdated(page)).toContainText('Alerts when the device Worker is older than the console.')
  })

  test('Cloudflare with a healthy device Worker shows its version', async ({ page }) => {
    await open(page, screen('settings-deployment'))
    await expect(deviceRow(page)).not.toContainText('Not reachable')
    await expect(deviceRow(page).locator('.mono')).toHaveCount(1)
  })
})

test('the skeleton holds the boxes the content fills, and nothing moves at the swap', async ({ page, context }) => {
  await fixClock(context)
  await signIn(context, 'owner')
  // Slow every answer so the skeleton shows (it appears after 200 ms) and can be measured.
  // `/me` is answered at once, so the page is on screen while its own data is on the way.
  await page.route('**/v1/dash/**', async (route) => {
    if (!route.request().url().includes('/v1/dash/me')) await new Promise((resolve) => setTimeout(resolve, 900))
    await route.continue()
  })
  // A release without an alert: the alert's strip is a line that arrives with the data, above the tiles.
  await page.goto(`${ORIGIN}/r/${IDS.PREVIOUS}`)
  await page.waitForSelector('[data-stable="tiles"] [aria-hidden="true"]', { timeout: 10_000 })
  const boxes = async () => {
    const out: Record<string, { y: number; h: number }> = {}
    for (const name of ['tiles', 'charts']) {
      const box = await page.locator(`[data-stable="${name}"]`).boundingBox()
      if (box) out[name] = { y: Math.round(box.y), h: Math.round(box.height) }
    }
    return out
  }
  const tiles = await page
    .locator('[data-stable="tiles"] [aria-hidden="true"] > *')
    .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height))
  for (const h of tiles) expect(h).toBeGreaterThanOrEqual(116)
  const before = await boxes()
  await settle(page)
  const after = await boxes()
  expect(after.tiles).toEqual(before.tiles)
  // The charts region only reserves its place until the tiles have swapped, so what it adds is below them.
  expect(after.charts!.y).toBeGreaterThanOrEqual(after.tiles!.y + after.tiles!.h)
})

test('offline disables what writes, with its tooltip', async ({ page, context }, info) => {
  test.skip(info.project.name.includes('phone'), 'the account menu is in the phone menu sheet, which has no hover')
  await open(page, screen('projects'))
  await context.setOffline(true)
  await expect(page.getByRole('status').filter({ hasText: 'You’re offline' })).toBeVisible()
  await page.getByRole('button', { name: 'Account' }).click()
  const signOut = page.getByRole('menuitem', { name: 'Sign out' })
  await expect(signOut).toHaveAttribute('aria-disabled', 'true')
  await signOut.hover()
  await expect(page.getByRole('tooltip')).toContainText('You’re offline.')
  await context.setOffline(false)
})

test('a failed sign-out keeps the member signed in and says so; a 401 counts as signed out', async ({ page }, info) => {
  test.skip(info.project.name.includes('phone'), 'the same code runs from the phone menu sheet')
  await open(page, screen('projects'))
  const signOut = async () => {
    await page.getByRole('button', { name: 'Account' }).click()
    await page.getByRole('menuitem', { name: 'Sign out' }).click()
  }

  for (const status of [500, 429]) {
    await page.route('**/v1/auth/signout', (route) =>
      route.fulfill({ status, json: { error: 'internal', message: 'The server is busy.' } }),
    )
    await signOut()
    await expect(
      page.locator('[data-slot="toast"]').filter({ hasText: 'Couldn’t sign out. Try again.' }).first(),
    ).toBeVisible()
    await expect(page).toHaveURL(`${ORIGIN}/`)
    await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible()
    await page.unroute('**/v1/auth/signout')
  }

  // The network is down for the request itself.
  await page.route('**/v1/auth/signout', (route) => route.abort())
  await signOut()
  await expect(
    page.locator('[data-slot="toast"]').filter({ hasText: 'Couldn’t sign out. Try again.' }).first(),
  ).toBeVisible()
  await expect(page).toHaveURL(`${ORIGIN}/`)
  await page.unroute('**/v1/auth/signout')

  // A 401 means the session is already gone: leave for the sign-in card, which then finds no session.
  await page.route('**/v1/auth/signout', (route) =>
    route.fulfill({ status: 401, json: { error: 'unauthorized', message: 'Sign in first.' } }),
  )
  await page.route('**/v1/dash/me', (route) =>
    route.fulfill({ status: 401, json: { error: 'unauthorized', message: 'Sign in first.' } }),
  )
  await signOut()
  await expect(page).toHaveURL(/\/sign-in/)
})

test('the crosshair and tooltip follow the pointer on every chart, and a mark is a button', async ({
  page,
  browserName,
}, info) => {
  test.skip(info.project.name.includes('phone'), 'a pointer test')
  await open(page, screen('release'))
  const plot = page.locator('[data-chart="downloads"] .chart-plot')
  const box = (await plot.boundingBox())!
  // The nearest point within 24 px is picked: the third of seven days sits a third of the way along.
  await page.mouse.move(box.x + box.width / 3, box.y + 40)
  await expect(page.locator('.chart-tip')).toHaveCount(1)
  await expect(page.locator('.chart-cross')).toHaveCount(4)
  await expect(page.locator('.chart-tip')).toContainText('(UTC)')
  // Marks are buttons in the lane; the first chart's lane is the only tab stop.
  const marks = page.locator('[data-chart="downloads"] .chart-mark, [data-chart="downloads"] .chart-chip')
  expect(await marks.count()).toBeGreaterThan(0)
  await expect(page.locator('[data-chart="active"] .chart-lane')).toHaveAttribute('aria-hidden', 'true')
  void browserName
})

test('under reduced motion nothing moves while the page loads', async ({ page, context }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await fixClock(context)
  await signIn(context, 'owner')
  await page.goto(`${ORIGIN}/r/${IDS.NEW}`)
  const names = new Set<string>()
  for (let i = 0; i < 10; i++) {
    for (const name of await page.evaluate(() =>
      document.getAnimations().map((a) => (a as CSSAnimation).animationName ?? ''),
    ))
      names.add(name)
    await page.waitForTimeout(50)
  }
  expect([...names].join(' ')).not.toMatch(/scale|translate|rise|slide/)
})

test('a channel with only a report or reminder open shows no Alert badge or critical line', async ({ page }) => {
  await open(page, screen('projects'))
  // `my-app`'s android/production holds one open reminder (#11) and no alert.
  const reminderOnly = page.locator('a', { hasText: 'android/production' })
  await expect(reminderOnly).toHaveCount(1)
  await expect(reminderOnly).not.toHaveAttribute('data-alert', /.*/)
  await expect(reminderOnly).not.toContainText('Alert')
  // The two channels with an open alert (my-app and other-app, ios/production) still show one.
  const alerting = page.locator('a[data-alert]')
  await expect(alerting).toHaveCount(2)
  await expect(alerting.filter({ hasText: 'Alert' })).toHaveCount(2)
})

test('the phone menu’s Inbox count is critical only while an alert is open', async ({ page }, info) => {
  test.skip(!info.project.name.includes('phone'), 'the phone menu')
  const count = () => page.getByRole('dialog').locator('[data-slot="count"]')
  const menu = async () => {
    await page.getByRole('button', { name: 'Open menu' }).click()
    await expect(count()).toBeVisible()
  }
  await open(page, screen('projects'))
  await menu()
  await expect(count()).toHaveClass(/text-crit-text/)

  // The same inbox without its alerts: the count stays, in the neutral tint.
  await page.reload()
  await page.route('**/v1/dash/items?*', async (route) => {
    const response = await route.fetch()
    const body = (await response.json()) as { items: { severity: string }[] }
    await route.fulfill({ response, json: { ...body, items: body.items.filter((i) => i.severity !== 'alert') } })
  })
  await page.reload()
  await page.waitForSelector('h1', { timeout: 15_000 })
  await menu()
  await expect(count()).toHaveClass(/text-neutral-text/)
  await expect(count()).not.toHaveClass(/text-crit-text/)
})
