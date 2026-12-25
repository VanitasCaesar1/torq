/**
 * The screens the browser tests walk: each has an address, a role to sign in as (or none), and what to wait for. The
 * screenshot, axe and reflow tests all read this one list, so a new screen is added once.
 */
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import type { BrowserContext, Page } from '@playwright/test'
import type { ErrorGroup, MeResponse, Ramp, RampDetail, ReleaseResponse } from 'torq-protocol'
import { FRAMEWORK, IDS, LINKS, NOW, SESSIONS } from './fixtures/seed'
import { ANNOUNCEMENTS, mockAnnouncements } from './announcements-mock'
import { mockFeedbackSettings } from './feedback-mock'
import { mockAlerts } from './alerts-mock'
import { mockNotify, type MockOptions as NotifyOptions } from './notify-mock'
import { interceptWrite, mockScreenshot } from './report-mock'
import { mockTeam, stubPasskeyPrompt, type TeamMock } from './team-mock'
import { mockTokens } from './tokens-mock'

export { IDS, LINKS, NOW }
export const PORT = Number(process.env.TORQ_SCREENS_PORT ?? 5373)
export const ORIGIN = `http://localhost:${PORT}`

export type Role = keyof typeof SESSIONS

/** Opens a session cookie for the role: the dev cookie name, since the test server runs with `TORQ_DEV=1`. */
export async function signIn(context: BrowserContext, role: Role): Promise<void> {
  await context.addCookies([
    { name: 'torq_session', value: SESSIONS[role], url: ORIGIN, httpOnly: true, sameSite: 'Strict' },
  ])
}

/** Every request carries the fixed clock, so "today" is 5 Dec 2026 and the charts have the days the baselines show. */
export async function fixClock(context: BrowserContext): Promise<void> {
  await context.setExtraHTTPHeaders({ 'x-torq-now': NOW })
  // The page's own clock too, so "14 min. ago" reads the same on every day the test runs. Timers keep running.
  await context.clock.setFixedTime(new Date(NOW))
}

export interface Screen {
  name: string
  path: string
  /** Signed in as this role; none for the quiet screens. */
  role?: Role
  /** Runs before the page loads: mock an answer, slow one down. */
  before?: (page: Page) => Promise<void>
  /** Runs after the page is ready, before the picture. */
  after?: (page: Page) => Promise<void>
  /** Skip the axe run (a state that is meant to look broken). */
  noAxe?: boolean
  /**
   * A selector of something that shows while a request is still on its way. The screen is a loading state: the picture
   * is taken once it shows, without waiting for the page to settle.
   */
  pending?: string
  /** Only exists under 640 px (the phone's Actions… sheet). */
  phoneOnly?: boolean
  /** Not offered under 640 px (the shortcuts overlay: touch has no keyboard). */
  desktopOnly?: boolean
}

const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) })

export const mock = async (page: Page, pattern: string, answer: ReturnType<typeof json>): Promise<void> => {
  await page.route(pattern, (route) => route.fulfill(answer))
}

/** Answers the release request with the real answer, changed by `change`. */
export async function patchRelease(page: Page, id: string, change: (body: ReleaseResponse) => void): Promise<void> {
  await page.route(`**/v1/dash/releases/${id}?*`, async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'x-torq-now': NOW } })
    const body = (await response.json()) as ReleaseResponse
    change(body)
    await route.fulfill({ response, json: body })
  })
}

/** Answers `GET /v1/dash/me` with the real answer, changed by `change`. */
export async function patchMe(page: Page, change: (body: MeResponse) => void): Promise<void> {
  await page.route('**/v1/dash/me', async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'x-torq-now': NOW } })
    const body = (await response.json()) as MeResponse
    change(body)
    await route.fulfill({ response, json: body })
  })
}

/** A deployment on Docker: one process serves both, so `/me` names the target and has no device Worker. */
export const onDocker = (page: Page): Promise<void> =>
  patchMe(page, (body) => {
    body.deployment.target = 'docker'
    body.deviceWorker = null
  })

/** Answers the session request with the real answer, its `checks.lastOk` replaced: null, or an ISO time. */
export const patchLastOk = (page: Page, lastOk: string | null): Promise<void> =>
  patchMe(page, (body) => {
    body.checks.lastOk = lastOk
  })

/** A time this many minutes before the fixed clock, as the server writes one. */
export const minutesBeforeNow = (minutes: number): string => new Date(Date.parse(NOW) - minutes * 60_000).toISOString()

/** The release page as a paused release, with the open alert and the check's auto-pause the server can't make yet. */
export const pausedRelease =
  (options: { alert?: boolean; autoPaused?: boolean } = {}) =>
  (body: ReleaseResponse) => {
    body.release.state = 'paused'
    body.release.paused = true
    body.openAlert = options.alert
      ? {
          number: 12,
          openedAt: '2026-12-05T11:46:00.000Z',
          autoPausedAt: options.autoPaused ? '2026-12-05T11:46:00.000Z' : null,
        }
      : null
  }

const IN_SHEET = new Set(['stop', 'pause', 'raise', 'unpause', 'enable', 'ramp-edit', 'ramp-resume'])

/** The numbers of a ramp's last check: step 2 of 4 on the fixture's new release, 34 of 50 launches, 80 minutes in. */
export const rampDetail = (over: Partial<RampDetail> = {}): RampDetail => ({
  n: 34,
  applied: 34,
  failed: 0,
  rate: 0,
  lower: 0,
  upper: 0.1,
  threshold: 0.05,
  minSample: 50,
  elapsedMinutes: 80,
  dwellMinutes: 120,
  capNow: 12,
  capAtDwell: 18,
  comparison: { releaseId: IDS.PREVIOUS, label: 3, n: 5512, failed: 22, verdict: 'same', points: 0 },
  gates: {
    failure_cap: 'passed',
    failure_rate: 'passed',
    regression: 'passed',
    dwell: 'waiting',
    sample: 'waiting',
    rate_high: 'passed',
  },
  ...over,
})

/**
 * A ramp on the fixture's new release, which is at 10%: steps 5, 10, 25, 100, on step 2 and waiting for its dwell. The
 * fixture's database has none, so a screen says it is on a ramp by changing the release's answer, as `pausedRelease`
 * does for a pause. `changeRamp` replaces the whole detail for the states the gates tell apart.
 */
export const rampOf = (over: Partial<Ramp> = {}): Ramp => ({
  releaseId: IDS.NEW,
  appId: 'my-app',
  platform: 'ios',
  channel: 'production',
  frameworkId: FRAMEWORK,
  steps: [5, 10, 25, 100],
  step: 1,
  dwellMinutes: 120,
  threshold: 0.05,
  minSample: 50,
  referenceDevices: 16_000,
  state: 'active',
  stepStartedAt: '2026-12-05T10:40:00.000Z',
  stepFrom: 5,
  reason: 'dwell',
  detail: rampDetail(),
  checkedAt: '2026-12-05T11:45:00.000Z',
  endReason: null,
  createdBy: 'user:u-sam',
  createdAt: '2026-12-05T09:00:00.000Z',
  endedBy: null,
  endedAt: null,
  ...over,
})

/** The ramp of a hold: 10 failed launches in 80 on step 2, the failure rate's lower bound at 5.6%. */
export const heldRamp = (over: Partial<Ramp> = {}): Ramp =>
  rampOf({
    state: 'held',
    reason: 'failure_rate',
    detail: rampDetail({
      n: 80,
      applied: 70,
      failed: 10,
      rate: 0.125,
      lower: 0.056,
      upper: 0.2,
      gates: {
        failure_cap: 'passed',
        failure_rate: 'failed',
        regression: 'waiting',
        dwell: 'waiting',
        sample: 'passed',
        rate_high: 'waiting',
      },
    }),
    ...over,
  })

/** The release page of the new release on a ramp, and whatever else `also` changes in the answer. */
export const withRamp =
  (ramp: Ramp | null, also?: (body: ReleaseResponse) => void) =>
  (page: Page): Promise<void> =>
    patchRelease(page, IDS.NEW, (body) => {
      body.release.ramp = ramp
      also?.(body)
    })

/** PR 4's composed map of a real NitroUI app, gzipped as the server stores it, and the stack Hermes printed for it. */
const FIXTURES = new URL('../../torq-protocol/test/fixtures/symbolicate/', import.meta.url)
export const MAP_GZIP = gzipSync(readFileSync(new URL('composed.map.json', FIXTURES)))
export const STACK = readFileSync(new URL('stack-v96.txt', FIXTURES), 'utf8')

const SOURCE_MAP = {
  bytes: 49_152,
  sha256: 'ab'.repeat(32),
  uploadedAt: '2026-12-05T10:30:00.000Z',
  uploadedBy: 'user:u-sam',
}

/**
 * The new release with a stored source map: the Details row shows its size, and the map route answers with the real
 * gzip bytes (the fixture's database has no R2 object for it).
 */
export const withSourceMap = async (page: Page): Promise<void> => {
  await patchRelease(page, IDS.NEW, (body) => {
    body.sourceMap = SOURCE_MAP
  })
  await mockMapRoute(page)
}

const mockMapRoute = async (page: Page): Promise<void> => {
  await page.route(`**/v1/dash/releases/${IDS.NEW}/source-map`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/gzip', body: MAP_GZIP }),
  )
}

/**
 * Error groups for the new release: PR 4's stack, so offset 3930 is `src/cart.ts:7:37`, and 4037 has no position in the
 * map. Counts are made up. The first group's key and sample are the stack's own frames.
 */
const SAMPLE = [3930, 3978, 4093, 434, 4037, 916, 306, 241]
export const GROUPS: ErrorGroup[] = [
  {
    key: [3930, 3978, 4093],
    top: 3930,
    sample: SAMPLE,
    reports: 214,
    failed: 41,
    err: 0,
    firstDay: '2026-12-03',
    lastDay: '2026-12-05',
  },
  {
    key: [3978, 4093, 434],
    top: 3978,
    sample: [3978, 4093, 434, 916],
    reports: 38,
    failed: 0,
    err: 0,
    firstDay: '2026-12-05',
    lastDay: '2026-12-05',
  },
  {
    key: [4037, 916, 306],
    top: 4037,
    sample: [4037, 916, 306, 241],
    reports: 9,
    failed: 2,
    err: 0,
    firstDay: '2026-11-30',
    lastDay: '2026-12-02',
  },
]
/** The same list with a group that took an evicted one's slot: its count is "at most". */
export const EVICTED: ErrorGroup[] = [GROUPS[0]!, { ...GROUPS[1]!, reports: 120, err: 74 }, GROUPS[2]!]

/**
 * The new release's `GET /errors` answer. With `map` the release also has its source map, as `withSourceMap` makes it;
 * without one the rows show bytecode offsets. `hold` never answers: the section stays on its skeleton.
 */
export const withErrors =
  (groups: ErrorGroup[], options: { map?: boolean; hold?: boolean } = {}) =>
  async (page: Page): Promise<void> => {
    // One patch of the release answer: a second `patchRelease` would replace this one, not add to it.
    await patchRelease(page, IDS.NEW, (body) => {
      if (options.map) body.sourceMap = SOURCE_MAP
      // The Failure reasons chart's neighbour: `stats` holds 1,920 JavaScript errors, the totals line's number.
      const last = body.days[body.days.length - 1]
      if (last) last.jsError = 1920
    })
    if (options.map) await mockMapRoute(page)
    await page.route(`**/v1/dash/releases/${IDS.NEW}/errors`, (route) => {
      if (options.hold) return
      if (route.request().method() !== 'GET') return route.fallback()
      return route.fulfill(json({ groups, sourceMap: options.map ? SOURCE_MAP : null }))
    })
  }

/** The new release's audit rows, as the Audit panel reads them. The newest first. */
export const withAudit =
  (entries: Record<string, unknown>[]) =>
  (page: Page): Promise<void> =>
    mock(page, '**/v1/dash/audit?*', json({ entries }))

/** The ramps route: the current ramp on the channel, as the Set up dialog reads it. */
export const withCurrentRamps =
  (current: Ramp[]) =>
  (page: Page): Promise<void> =>
    mock(page, '**/v1/dash/ramps?*', json({ current, ramps: current }))

/**
 * Opens an action the way a member does at this width: the page's own button, else the phone's `Actions…` sheet, else the
 * `…` menu.
 */
export async function trigger(page: Page, id: string): Promise<void> {
  const direct = page.locator(`[data-action="${id}"]:visible`)
  const actions = page.locator('[data-action="actions"]:visible')
  if ((await direct.count()) > 0) {
    await direct.first().click()
  } else if (IN_SHEET.has(id) && (await actions.count()) > 0) {
    await actions.click()
    const item = page.locator(`[data-action-item="${id}"]`)
    await item.click()
    // The sheet stays on the page while it leaves, and `layer` would find it in place of the one the action opens.
    await item.waitFor({ state: 'hidden' })
  } else {
    await page.locator('[data-action="more"]:visible').first().click()
    await page.locator(`[data-action-item="${id}"]`).click()
  }
  // A press on a layer that still moves can miss its button.
  await still(page)
}

/** The open dialog or sheet. */
export const layer = (page: Page) => page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first()

/** Opens an action and waits for its layer to have arrived and the page behind to be still. */
export const openLayer = (id: string) => async (page: Page) => {
  await trigger(page, id)
  await layer(page).waitFor()
  await page.waitForTimeout(350)
}

/** Opens an action that only the `…` menu holds, at any width, and waits for its layer and the page behind to be still. */
export const openFromMenu = (id: string) => async (page: Page) => {
  await page.locator('[data-action="more"]:visible').first().click()
  await page.locator(`[data-action-item="${id}"]`).click()
  await layer(page).waitFor()
  await page.waitForTimeout(350)
}

/** The Errors section's `…` menu, then Clear groups…: waits for the dialog and the page behind to be still. */
export async function openErrorsClear(page: Page): Promise<void> {
  await page.locator('[data-action="errors-more"]:visible').click()
  await page.locator('[data-action-item="errors-clear"]').click()
  await layer(page).waitFor()
  await page.waitForTimeout(350)
}

/** Opens the item's `…` menu and chooses a row, at whatever width: the pane's own `More` button. */
export async function openItemMenu(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'More', exact: true }).click()
  await page.getByRole('menuitem', { name }).click()
}

/** Answers Settings → Tokens' API from tests/tokens-mock.ts, so the screens need no tokens in the fixture's database. */
const withTokens =
  (options?: Parameters<typeof mockTokens>[1]) =>
  async (page: Page): Promise<void> => {
    await mockTokens(page, options)
  }

/** Opens one of Settings → Tokens' dialogs by its button, and waits for it and the page behind to be still. */
const openTokenLayer = (button: string) => async (page: Page) => {
  await page.locator(`[data-action="${button}"]:visible`).first().click()
  await layer(page).waitFor()
  await page.waitForTimeout(350)
}

/** Creates a personal token through the dialog, so the screen shows the dialog that holds it. */
const createdToken = async (page: Page) => {
  await openTokenLayer('create-token')(page)
  await layer(page).getByLabel('Label').fill('laptop')
  await layer(page).locator('[data-slot="confirm"]').click()
  await layer(page).getByRole('heading', { name: 'Token created' }).waitFor()
  await page.waitForTimeout(350)
}

/** Answers the team routes (members, invites, passkeys, rename) from tests/team-mock.ts. */
const withTeam =
  (options?: Parameters<typeof mockTeam>[1], also?: (page: Page, api: TeamMock) => Promise<void>) =>
  async (page: Page): Promise<void> => {
    const api = await mockTeam(page, options)
    await also?.(page, api)
  }

/** Opens a dialog by a button of the section's own, and waits for it and the page behind to be still. */
const openTeamLayer = (button: string) => async (page: Page) => {
  await page.locator(`[data-action="${button}"]:visible`).first().click()
  await layer(page).waitFor()
  await page.waitForTimeout(350)
}

/** Opens a members row's dialog: the role select (a `to` role) or the `…` menu's Remove. */
const memberLayer =
  (id: string, change: { role: 'viewer' | 'releaser' | 'owner' } | { remove: string }) => async (page: Page) => {
    if ('role' in change) {
      await page.locator(`[data-member="${id}"]:visible select`).selectOption(change.role)
    } else {
      await page.locator(`[data-member="${id}"]:visible [data-member-actions]`).click()
      await page.getByRole('menuitem', { name: change.remove }).click()
    }
    await layer(page).waitFor()
    await page.waitForTimeout(350)
  }

/** Answers Settings → Projects and Settings → Feedback's API from tests/feedback-mock.ts. */
const withFeedbackSettings =
  (options?: Parameters<typeof mockFeedbackSettings>[1]) =>
  async (page: Page): Promise<void> => {
    await mockFeedbackSettings(page, options)
  }

/** Opens a project row's `…` menu item, and waits for its dialog and the page behind to be still. */
const projectMenuLayer = (appId: string, item: string) => async (page: Page) => {
  await page.locator(`[data-project-actions="${appId}"]:visible`).click()
  await page.getByRole('menuitem', { name: item }).click()
  await layer(page).waitFor()
  await page.waitForTimeout(350)
}

/** Asks for a project's feedback switch to move, and waits for the confirmation. */
const feedbackLayer = (appId: string) => async (page: Page) => {
  await page.locator(`[data-project-feedback="${appId}"]:visible`).click()
  await layer(page).waitFor()
  await page.waitForTimeout(350)
}

/** Turns notifications on and answers their API from tests/notify-mock.ts. */
const withNotify =
  (options: NotifyOptions = {}) =>
  async (page: Page): Promise<void> => {
    await mockNotify(page, options)
  }

/** Answers Settings → Alerts' API from tests/alerts-mock.ts. */
const withAlerts =
  (options?: Parameters<typeof mockAlerts>[1]) =>
  async (page: Page): Promise<void> => {
    await mockAlerts(page, options)
  }

/** Opens the Add target dialog, at a kind, and waits for it and the page behind to be still. */
const openAddTarget = (kind?: 'Discord' | 'Webhook' | 'Email') => async (page: Page) => {
  await page.locator('[data-action="add-target"]:visible').first().click()
  await layer(page).waitFor()
  if (kind) await layer(page).getByRole('radio', { name: kind }).click()
  await page.waitForTimeout(350)
}

/** The words a long reply is made of: 3,812 characters, past the point where the count shows. */
export const LONG_REPLY = 'We could reproduce the freeze on the staging build and are looking into the cause. '
  .repeat(48)
  .slice(0, 3812)

/** Types into the report's reply box. */
const typeReply = (text: string) => async (page: Page) => {
  await page.getByLabel('Reply', { exact: true }).fill(text)
}

/** Opens the report's `…` menu and chooses a row owners have, and waits for its dialog and the page behind to be still. */
const reportMenuLayer = (item: string) => async (page: Page) => {
  await openItemMenu(page, item)
  await layer(page).waitFor()
  await page.waitForTimeout(350)
}

/** No reports at all, whatever the lists would say: the inbox's empty answer, as `inbox-empty` makes it. */
const noReports = (page: Page) => mock(page, '**/v1/dash/items?*', json({ items: [] }))

/** The report's detail, a made-up screenshot for it, and a stand-in in front of one write. */
const withReport =
  (write?: { pattern: RegExp; method: string; fail?: boolean }) =>
  async (page: Page): Promise<void> => {
    await mockScreenshot(page)
    if (write) {
      const control = await interceptWrite(page, write.pattern, write.method)
      if (write.fail) control.fail()
    }
  }

const REPLY_WRITE = /\/v1\/dash\/items\/my-app\/9\/messages$/
const ERASE_WRITE = /\/v1\/dash\/feedback\?/

const PASSKEY_LAYER = async (page: Page) => {
  await page.locator('[data-passkey="pk-laptop"] [data-action="remove-passkey"]').click()
  await layer(page).waitFor()
  await page.waitForTimeout(350)
}

/** Answers the announcement routes from tests/announcements-mock.ts: the fixture has none in its database. */
const withAnnouncements =
  (options?: Parameters<typeof mockAnnouncements>[1]) =>
  async (page: Page): Promise<void> => {
    await mockAnnouncements(page, options)
  }

/** Types a title, a body and a link into the announcement form, so the preview has something to draw. */
const typeAnnouncement = async (page: Page): Promise<void> => {
  await page.getByLabel('Title', { exact: true }).fill('Maintenance tonight')
  await page
    .getByLabel('Body', { exact: true })
    .fill('The app is read-only from 01:00 to 02:00 UTC while we move the database.')
  await page.getByLabel(/Link/).fill('https://status.example.com/maintenance')
  await page.getByLabel('Platform').selectOption('ios')
  await page.getByLabel('Channel').selectOption('production')
}

/** Three announcements already showing everywhere, for the form's limit row. */
const THREE_SHOWING = ['one', 'two', 'three'].map((n, i) => ({
  ...ANNOUNCEMENTS[1]!,
  id: `showing-${n}`,
  title: `Showing ${n}`,
  platform: null,
  channel: null,
  startsAt: `2026-12-0${i + 1}T09:00:00.000Z`,
  endsAt: null,
}))

/** Fills the form and asks to publish, and waits for the dialog and the page behind to be still. */
const publishLayer = async (page: Page): Promise<void> => {
  await typeAnnouncement(page)
  await page.getByLabel(/Ends/).fill('2026-12-06T14:00')
  await page.locator('[data-action="publish-announcement"]:visible').click()
  await layer(page).waitFor()
  await page.waitForTimeout(350)
}

/** Opens a row's `…` menu, chooses End, and waits for the dialog and the page behind to be still. */
const endLayer = (id: string) => async (page: Page) => {
  await page.locator(`[data-announcement="${id}"]:visible [data-announcement-actions]`).click()
  await page.getByRole('menuitem', { name: 'End announcement…' }).click()
  await layer(page).waitFor()
  await page.waitForTimeout(350)
}

export const SCREENS: Screen[] = [
  { name: 'sign-in', path: '/sign-in' },
  { name: 'claim', path: `/claim/${LINKS.claim}` },
  { name: 'claim-dead', path: '/claim/this-link-was-never-made' },
  {
    name: 'claim-owner-exists',
    path: `/claim/${LINKS.claim}`,
    before: (page) =>
      mock(
        page,
        '**/v1/auth/claim/options',
        json({ error: 'conflict', message: 'this deployment already has an owner' }, 409),
      ),
  },
  { name: 'recover', path: `/recover/${LINKS.recover}` },
  { name: 'invite', path: `/invite/${LINKS.invite}` },
  { name: 'invite-expired', path: `/invite/${LINKS.inviteExpired}` },
  { name: 'invite-used', path: `/invite/${LINKS.inviteUsed}` },
  { name: 'invite-signed-in', path: `/invite/${LINKS.invite}`, role: 'owner' },
  { name: 'projects', path: '/', role: 'owner' },
  { name: 'project', path: '/p/my-app', role: 'owner' },
  { name: 'channel', path: '/p/my-app/ios/production', role: 'owner' },
  { name: 'release', path: `/r/${IDS.NEW}`, role: 'owner' },
  { name: 'release-no-count', path: `/r/${IDS.OTHER_NEW}`, role: 'owner' },
  // A React Native release: its Details name the framework.
  { name: 'release-react-native', path: `/r/${IDS.RN}`, role: 'owner' },
  // The checks banner: no run yet, and a last good run of 10:42 against the clock's 12:00.
  { name: 'checks-banner-never', path: '/', role: 'owner', before: (page) => patchLastOk(page, null) },
  {
    name: 'checks-banner-late',
    path: '/',
    role: 'owner',
    before: (page) => patchLastOk(page, minutesBeforeNow(78)),
  },
  { name: 'settings-deployment', path: '/settings/deployment', role: 'owner' },
  { name: 'settings-deployment-viewer', path: '/settings/deployment', role: 'viewer' },
  { name: 'settings-deployment-docker', path: '/settings/deployment', role: 'owner', before: onDocker },
  { name: 'settings-audit', path: '/settings/audit', role: 'owner' },
  { name: 'settings-audit-release', path: `/settings/audit?target=${IDS.NEW}`, role: 'owner' },
  { name: 'settings-tokens', path: '/settings/tokens', role: 'owner', before: withTokens() },
  {
    name: 'settings-tokens-viewer',
    path: '/settings/tokens',
    role: 'viewer',
    before: withTokens({ role: 'viewer' }),
  },
  {
    name: 'settings-tokens-empty',
    path: '/settings/tokens',
    role: 'owner',
    before: withTokens({ personal: [], service: [] }),
  },
  {
    name: 'settings-tokens-error',
    path: '/settings/tokens',
    role: 'owner',
    before: (page) =>
      mock(page, '**/v1/dash/tokens', json({ error: 'internal', message: 'The database is busy.' }, 500)),
  },
  {
    name: 'settings-tokens-create',
    path: '/settings/tokens',
    role: 'owner',
    before: withTokens(),
    after: openTokenLayer('create-token'),
  },
  {
    name: 'settings-tokens-create-invalid',
    path: '/settings/tokens',
    role: 'owner',
    before: withTokens(),
    after: async (page) => {
      await openTokenLayer('create-token')(page)
      await layer(page).locator('[data-slot="confirm"]').click()
      await layer(page).getByText('Enter a label.').waitFor()
    },
  },
  {
    name: 'settings-tokens-create-service',
    path: '/settings/tokens',
    role: 'owner',
    before: withTokens(),
    after: openTokenLayer('create-service-token'),
  },
  {
    name: 'settings-token-created',
    path: '/settings/tokens',
    role: 'owner',
    before: withTokens(),
    after: createdToken,
  },
  {
    name: 'settings-tokens-revoke',
    path: '/settings/tokens',
    role: 'owner',
    before: withTokens(),
    after: async (page) => {
      await page.getByRole('button', { name: 'Actions for laptop' }).click()
      await page.getByRole('menuitem', { name: 'Revoke token…' }).click()
      await layer(page).waitFor()
      await page.waitForTimeout(350)
    },
  },
  { name: 'settings-members', path: '/settings/members', role: 'owner', before: withTeam() },
  {
    name: 'settings-members-no-invites',
    path: '/settings/members',
    role: 'owner',
    before: withTeam({ invites: [] }),
  },
  {
    name: 'settings-members-error',
    path: '/settings/members',
    role: 'owner',
    before: (page) =>
      mock(page, '**/v1/dash/members', json({ error: 'internal', message: 'The database is busy.' }, 500)),
  },
  { name: 'settings-members-403', path: '/settings/members', role: 'viewer' },
  {
    name: 'settings-members-invite',
    path: '/settings/members',
    role: 'owner',
    before: withTeam(),
    after: openTeamLayer('invite-member'),
  },
  {
    name: 'settings-members-invite-created',
    path: '/settings/members',
    role: 'owner',
    before: withTeam(),
    after: async (page) => {
      await openTeamLayer('invite-member')(page)
      await layer(page)
        .getByRole('radio', { name: /Releaser/ })
        .check()
      await layer(page).locator('[data-slot="confirm"]').click()
      await layer(page).getByRole('heading', { name: 'Invite link' }).waitFor()
      await page.waitForTimeout(350)
    },
  },
  {
    name: 'settings-members-role',
    path: '/settings/members',
    role: 'owner',
    before: withTeam(),
    after: memberLayer('u-priya', { role: 'releaser' }),
  },
  {
    name: 'settings-members-remove',
    path: '/settings/members',
    role: 'owner',
    before: withTeam(),
    after: memberLayer('u-alex', { remove: 'Remove Alex Chen…' }),
  },
  { name: 'settings-passkeys', path: '/settings/passkeys', role: 'owner', before: withTeam() },
  {
    name: 'settings-passkeys-viewer',
    path: '/settings/passkeys',
    role: 'viewer',
    before: withTeam({ passkeys: [{ id: 'pk-one', createdAt: '2026-11-12T09:00:00.000Z', lastUsedAt: null }] }),
  },
  {
    name: 'settings-passkeys-error',
    path: '/settings/passkeys',
    role: 'owner',
    before: withTeam({ checked: true }, async (page) => {
      await stubPasskeyPrompt(page, { cancel: 'create' })
    }),
    after: async (page) => {
      await page.locator('[data-action="add-passkey"]:visible').click()
      await page.getByRole('alert').waitFor()
    },
  },
  {
    name: 'settings-passkeys-load-error',
    path: '/settings/passkeys',
    role: 'owner',
    before: (page) =>
      mock(page, '**/v1/dash/passkeys', json({ error: 'internal', message: 'The database is busy.' }, 500)),
  },
  {
    name: 'settings-passkeys-remove',
    path: '/settings/passkeys',
    role: 'owner',
    before: withTeam(),
    after: PASSKEY_LAYER,
  },
  {
    name: 'settings-deployment-rename',
    path: '/settings/deployment',
    role: 'owner',
    before: withTeam(),
    after: openTeamLayer('rename'),
  },
  { name: 'settings-projects', path: '/settings/projects', role: 'owner', before: withFeedbackSettings() },
  {
    name: 'settings-projects-empty',
    path: '/settings/projects',
    role: 'owner',
    before: withFeedbackSettings({ projects: [] }),
  },
  {
    name: 'settings-projects-error',
    path: '/settings/projects',
    role: 'owner',
    before: (page) =>
      mock(page, '**/v1/dash/projects', json({ error: 'internal', message: 'The database is busy.' }, 500)),
  },
  { name: 'settings-projects-403', path: '/settings/projects', role: 'viewer' },
  {
    name: 'settings-projects-rename',
    path: '/settings/projects',
    role: 'owner',
    before: withFeedbackSettings(),
    after: projectMenuLayer('field-app', 'Rename…'),
  },
  {
    name: 'settings-projects-rename-invalid',
    path: '/settings/projects',
    role: 'owner',
    before: withFeedbackSettings(),
    after: async (page) => {
      await projectMenuLayer('my-app', 'Rename…')(page)
      await layer(page).getByLabel('Name').fill('A'.repeat(61))
      await layer(page).locator('[data-slot="confirm"]').click()
      await layer(page).getByText('Use 60 characters or fewer.').waitFor()
    },
  },
  {
    name: 'settings-projects-feedback-on',
    path: '/settings/projects',
    role: 'owner',
    before: withFeedbackSettings(),
    after: feedbackLayer('field-app'),
  },
  {
    name: 'settings-projects-feedback-off',
    path: '/settings/projects',
    role: 'owner',
    before: withFeedbackSettings(),
    after: feedbackLayer('my-app'),
  },
  {
    name: 'settings-projects-feedback-failed',
    path: '/settings/projects',
    role: 'owner',
    before: async (page) => {
      const api = await mockFeedbackSettings(page)
      api.fail.put = 503
    },
    after: async (page) => {
      await feedbackLayer('field-app')(page)
      await layer(page).locator('[data-slot="confirm"]').click()
      await layer(page).getByRole('alert').waitFor()
    },
  },
  { name: 'settings-feedback', path: '/settings/feedback', role: 'owner', before: withFeedbackSettings() },
  {
    name: 'settings-feedback-invalid',
    path: '/settings/feedback',
    role: 'owner',
    before: withFeedbackSettings(),
    after: async (page) => {
      const field = page.getByLabel('Reports a day')
      await field.fill('0')
      await field.blur()
      await page.getByText('Enter a whole number, 1 or more.').waitFor()
    },
  },
  {
    name: 'settings-feedback-failed',
    path: '/settings/feedback',
    role: 'owner',
    before: async (page) => {
      const api = await mockFeedbackSettings(page)
      api.fail.patch = 503
    },
    after: async (page) => {
      await page.getByLabel('Keep reports for').fill('90')
      await page.locator('[data-action="save-feedback"]').click()
      await page.getByRole('alert').waitFor()
    },
  },
  {
    name: 'settings-feedback-error',
    path: '/settings/feedback',
    role: 'owner',
    before: (page) =>
      mock(page, '**/v1/dash/settings', json({ error: 'internal', message: 'The database is busy.' }, 500)),
  },
  { name: 'settings-feedback-403', path: '/settings/feedback', role: 'viewer' },
  { name: 'settings-alerts', path: '/settings/alerts', role: 'owner', before: withAlerts() },
  {
    name: 'settings-alerts-empty',
    path: '/settings/alerts',
    role: 'owner',
    before: withAlerts({ targets: [] }),
  },
  {
    name: 'settings-alerts-error',
    path: '/settings/alerts',
    role: 'owner',
    before: (page) =>
      mock(page, '**/v1/dash/alert-targets', json({ error: 'internal', message: 'The database is busy.' }, 500)),
  },
  { name: 'settings-alerts-403', path: '/settings/alerts', role: 'viewer' },
  {
    name: 'settings-alerts-add',
    path: '/settings/alerts',
    role: 'owner',
    before: withAlerts(),
    after: openAddTarget(),
  },
  {
    name: 'settings-alerts-add-invalid',
    path: '/settings/alerts',
    role: 'owner',
    before: withAlerts(),
    after: async (page) => {
      await openAddTarget()(page)
      await layer(page).getByLabel('Webhook URL').fill('http://hooks.example.com/x')
      await layer(page).getByLabel('Name').click()
      await layer(page).getByRole('checkbox', { name: 'Alerts' }).click()
      await layer(page).getByText('Use a link that starts with https://.').waitFor()
      await layer(page).getByText('Choose at least one.').waitFor()
    },
  },
  {
    name: 'settings-alerts-add-email',
    path: '/settings/alerts',
    role: 'owner',
    before: withAlerts(),
    after: openAddTarget('Email'),
  },
  {
    name: 'settings-alerts-secret',
    path: '/settings/alerts',
    role: 'owner',
    before: withAlerts(),
    after: async (page) => {
      await openAddTarget('Webhook')(page)
      await layer(page).getByLabel('Name').fill('CI hook')
      await layer(page).getByLabel('Webhook URL').fill('https://ci.example.com/hooks/x')
      await layer(page).locator('[data-slot="confirm"]').click()
      await layer(page).getByRole('heading', { name: 'Target added' }).waitFor()
      await page.waitForTimeout(350)
    },
  },
  {
    name: 'settings-alerts-change',
    path: '/settings/alerts',
    role: 'owner',
    before: withAlerts(),
    after: async (page) => {
      await page.locator('[data-target-actions="tgt-releases"]:visible').click()
      await page.getByRole('menuitem', { name: 'Change what it sends…' }).click()
      await layer(page).waitFor()
      await page.waitForTimeout(350)
    },
  },
  {
    name: 'settings-alerts-email-invalid',
    path: '/settings/alerts',
    role: 'owner',
    before: withAlerts(),
    after: async (page) => {
      const field = page.getByLabel('From address')
      await field.fill('not an address')
      await field.blur()
      await page.getByText('Enter an email address, like alerts@example.com.').waitFor()
    },
  },
  { name: 'inbox', path: '/inbox', role: 'owner' },
  { name: 'inbox-alert', path: '/inbox/my-app/12', role: 'owner' },
  { name: 'inbox-reminder', path: '/inbox/my-app/11', role: 'owner' },
  { name: 'inbox-report', path: '/inbox/my-app/9', role: 'owner', before: withReport() },
  { name: 'inbox-deployment', path: '/inbox/*/1', role: 'owner' },
  { name: 'inbox-mine', path: '/inbox?filter=mine', role: 'owner' },
  { name: 'inbox-project', path: '/inbox?appId=other-app', role: 'owner' },
  { name: 'inbox-viewer', path: '/inbox/my-app/12', role: 'viewer' },
  { name: 'feedback', path: '/feedback', role: 'owner', before: withReport() },
  { name: 'feedback-report', path: '/feedback/my-app/9', role: 'owner', before: withReport() },
  { name: 'feedback-report-viewer', path: '/feedback/my-app/9', role: 'viewer', before: withReport() },
  {
    name: 'feedback-menu',
    path: '/feedback/my-app/9',
    role: 'owner',
    before: withReport(),
    // An open Radix menu hides the page behind it with aria-hidden while its items hold focus: axe reports the page,
    // not the menu. The page and the menu's items are checked in the screens around it.
    noAxe: true,
    after: async (page) => {
      await page.getByRole('button', { name: 'More', exact: true }).click()
      await page.getByRole('menu').waitFor()
      await page.waitForTimeout(250)
    },
  },
  {
    name: 'feedback-lightbox',
    path: '/feedback/my-app/9',
    role: 'owner',
    before: withReport(),
    after: async (page) => {
      await page.getByRole('button', { name: 'Open screenshot' }).click()
      await page.locator('[data-slot="lightbox"] img').waitFor()
      await page.waitForFunction(() => {
        const image = document.querySelector<HTMLImageElement>('[data-slot="lightbox"] img')
        return image !== null && image.complete && image.naturalWidth > 0
      })
      await page.waitForTimeout(350)
    },
  },
  {
    name: 'feedback-reply-long',
    path: '/feedback/my-app/9',
    role: 'owner',
    before: withReport(),
    after: typeReply(LONG_REPLY),
  },
  {
    name: 'feedback-reply-failed',
    path: '/feedback/my-app/9',
    role: 'owner',
    before: withReport({ pattern: REPLY_WRITE, method: 'POST', fail: true }),
    after: async (page) => {
      await typeReply('Thanks. We are looking into it.')(page)
      await page.locator('[data-action="send-reply"]').click()
      await page.locator('[data-slot="reply"] [role="alert"]').waitFor()
    },
  },
  {
    name: 'feedback-erase',
    path: '/feedback/my-app/9',
    role: 'owner',
    before: withReport(),
    after: reportMenuLayer('Erase this install…'),
  },
  {
    name: 'feedback-erase-failed',
    path: '/feedback/my-app/9',
    role: 'owner',
    before: withReport({ pattern: ERASE_WRITE, method: 'DELETE', fail: true }),
    after: async (page) => {
      await reportMenuLayer('Erase this install…')(page)
      await layer(page).locator('[data-slot="confirm"]').click()
      await layer(page).locator('[role="alert"]').waitFor()
      await page.waitForTimeout(250)
    },
  },
  { name: 'feedback-mine', path: '/feedback?show=mine', role: 'owner', before: withReport() },
  { name: 'feedback-resolved', path: '/feedback?show=resolved', role: 'owner', before: withReport() },
  { name: 'feedback-off', path: '/feedback', role: 'owner', before: noReports },
  { name: 'feedback-off-viewer', path: '/feedback', role: 'viewer', before: noReports },
  {
    name: 'feedback-none',
    path: '/feedback',
    role: 'owner',
    before: async (page) => {
      await mockFeedbackSettings(page)
      await noReports(page)
    },
  },
  {
    name: 'feedback-error',
    path: '/feedback',
    role: 'owner',
    before: (page) =>
      mock(page, '**/v1/dash/items?*', json({ error: 'internal', message: 'The database is busy.' }, 500)),
  },
  { name: 'feedback-not-found', path: '/feedback/my-app/999', role: 'owner' },
  {
    name: 'inbox-empty',
    path: '/inbox',
    role: 'owner',
    before: (page) => mock(page, '**/v1/dash/items?*', json({ items: [] })),
  },
  { name: 'inbox-no-match', path: '/inbox?filter=mine&appId=other-app', role: 'owner' },
  {
    name: 'inbox-error',
    path: '/inbox',
    role: 'owner',
    before: (page) =>
      mock(page, '**/v1/dash/items?*', json({ error: 'internal', message: 'The database is busy.' }, 500)),
  },
  { name: 'inbox-not-found', path: '/inbox/my-app/999', role: 'owner' },
  {
    name: 'inbox-pause',
    path: '/inbox/my-app/12?confirm=pause',
    role: 'owner',
    after: async (page) => {
      await layer(page).waitFor()
      await page.waitForTimeout(350)
    },
  },
  {
    name: 'inbox-assign',
    path: '/inbox/my-app/12',
    role: 'owner',
    after: async (page) => {
      await openItemMenu(page, 'Assign…')
      await layer(page).waitFor()
      await page.waitForTimeout(350)
    },
  },
  {
    name: 'inbox-tag',
    path: '/inbox/my-app/12',
    role: 'owner',
    after: async (page) => {
      await openItemMenu(page, 'Tag…')
      await layer(page).getByLabel('Tags').fill('billing')
      await layer(page).getByLabel('Tags').press('Enter')
      await layer(page).waitFor()
      await page.waitForTimeout(350)
    },
  },
  {
    name: 'shortcuts',
    path: '/inbox',
    role: 'owner',
    desktopOnly: true,
    after: async (page) => {
      await page.keyboard.press('?')
      await layer(page).waitFor()
      await page.waitForTimeout(350)
    },
  },
  { name: 'settings-checks', path: '/settings/checks', role: 'owner' },
  { name: 'settings-checks-viewer', path: '/settings/checks', role: 'viewer' },
  { name: 'settings-checks-docker', path: '/settings/checks', role: 'owner', before: onDocker },
  {
    name: 'settings-checks-invalid',
    path: '/settings/checks',
    role: 'owner',
    after: async (page) => {
      const field = page.getByLabel('Minimum launches').first()
      await field.fill('10')
      await field.blur()
      await page.getByText('Enter a whole number, 20 or more.').first().waitFor()
    },
  },
  { name: 'not-found', path: '/nothing/here', role: 'owner' },
  { name: 'announcements', path: '/announcements', role: 'owner', before: withAnnouncements() },
  { name: 'announcements-viewer', path: '/announcements', role: 'viewer', before: withAnnouncements() },
  { name: 'announcements-ended', path: '/announcements?show=ended', role: 'owner', before: withAnnouncements() },
  {
    name: 'announcements-empty',
    path: '/announcements',
    role: 'owner',
    before: withAnnouncements({ announcements: [] }),
  },
  {
    name: 'announcements-error',
    path: '/announcements',
    role: 'owner',
    before: async (page) => {
      await mock(page, '**/v1/dash/announcements?*', json({ error: 'internal', message: 'The database is busy.' }, 500))
    },
  },
  {
    name: 'announcement-new',
    path: '/announcements/new',
    role: 'owner',
    before: withAnnouncements(),
    after: typeAnnouncement,
  },
  {
    name: 'announcement-new-limit',
    path: '/announcements/new?appId=my-app',
    role: 'owner',
    before: withAnnouncements({ announcements: THREE_SHOWING }),
    after: typeAnnouncement,
  },
  {
    name: 'announcement-new-invalid',
    path: '/announcements/new',
    role: 'owner',
    before: withAnnouncements(),
    after: async (page) => {
      await page.getByLabel(/Link/).fill('http://example.com')
      await page.getByLabel(/From binary version/).fill('v2')
      await page.locator('[data-action="publish-announcement"]:visible').click()
      await page.waitForTimeout(250)
    },
  },
  { name: 'announcement-new-viewer', path: '/announcements/new', role: 'viewer', before: withAnnouncements() },
  {
    name: 'announcement-publish',
    path: '/announcements/new?appId=my-app',
    role: 'owner',
    before: withAnnouncements(),
    after: publishLayer,
  },
  {
    name: 'announcement-end',
    path: '/announcements?appId=my-app',
    role: 'owner',
    before: withAnnouncements(),
    after: endLayer('a-showing'),
  },
  { name: 'announcement', path: '/announcements/a-open', role: 'owner', before: withAnnouncements() },
  { name: 'announcement-ended', path: '/announcements/a-ended-old', role: 'owner', before: withAnnouncements() },
  { name: 'announcement-not-found', path: '/announcements/does-not-exist', role: 'owner', before: withAnnouncements() },
  // Source maps (docs/designs/error-reports.md, "Symbolication in the console"): the Details row, then the dialog.
  { name: 'release-source-map', path: `/r/${IDS.NEW}`, role: 'owner', before: withSourceMap },
  {
    name: 'symbolicate',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withSourceMap,
    after: async (page) => {
      await openFromMenu('symbolicate')(page)
      await layer(page).getByLabel('Stack').fill(STACK)
      await layer(page).locator('[data-slot="symbolicated"]').waitFor()
    },
  },
  {
    name: 'symbolicate-empty',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withSourceMap,
    after: openFromMenu('symbolicate'),
  },
  { name: 'symbolicate-no-map', path: `/r/${IDS.NEW}`, role: 'owner', after: openFromMenu('symbolicate') },
  // Error groups (docs/designs/error-reports.md, "Error groups in the console"): the release's section, and the inbox.
  { name: 'errors', path: `/r/${IDS.NEW}`, role: 'owner', before: withErrors(GROUPS, { map: true }) },
  {
    name: 'errors-open',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withErrors(GROUPS, { map: true }),
    after: async (page) => {
      await page.locator('[data-slot="error-group"] button').first().click()
      await page.locator('[data-slot="error-sample"]').waitFor()
    },
  },
  { name: 'errors-no-map', path: `/r/${IDS.NEW}`, role: 'owner', before: withErrors(GROUPS) },
  { name: 'errors-evicted', path: `/r/${IDS.NEW}`, role: 'owner', before: withErrors(EVICTED, { map: true }) },
  { name: 'errors-empty', path: `/r/${IDS.NEW}`, role: 'owner', before: withErrors([], { map: true }) },
  {
    name: 'errors-loading',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withErrors([], { hold: true }),
    pending: '[data-slot="errors-skeleton"]',
  },
  {
    name: 'errors-error',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: (page) =>
      mock(
        page,
        `**/v1/dash/releases/${IDS.NEW}/errors`,
        json({ error: 'internal', message: 'The database is busy.' }, 500),
      ),
  },
  {
    name: 'errors-clear',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withErrors(GROUPS, { map: true }),
    after: openErrorsClear,
  },
  { name: 'errors-viewer', path: `/r/${IDS.NEW}`, role: 'viewer', before: withErrors(GROUPS, { map: true }) },
  { name: 'inbox-top-errors', path: '/inbox/my-app/12', role: 'owner', before: withErrors(GROUPS, { map: true }) },
  // Every dialog and sheet that a release action opens.
  { name: 'raise', path: `/r/${IDS.NEW}`, role: 'owner', after: openLayer('raise') },
  { name: 'pause', path: `/r/${IDS.NEW}`, role: 'owner', after: openLayer('pause') },
  { name: 'stop', path: `/r/${IDS.NEW}`, role: 'owner', after: openLayer('stop') },
  {
    name: 'stop-typed',
    path: `/r/${IDS.PREVIOUS}`,
    role: 'owner',
    after: async (page) => {
      await openLayer('stop')(page)
      await layer(page).getByRole('textbox').fill('ios/production')
    },
  },
  // The oldest live release: no older release to go to, so its devices go to the store build.
  { name: 'stop-store', path: `/r/${IDS.OLDER}`, role: 'owner', after: openLayer('stop') },
  { name: 'enable', path: `/r/${IDS.STOPPED}`, role: 'owner', after: openLayer('enable') },
  {
    name: 'unpause',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: (page) => patchRelease(page, IDS.NEW, pausedRelease()),
    after: openLayer('unpause'),
  },
  {
    name: 'unpause-alert',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: (page) => patchRelease(page, IDS.NEW, pausedRelease({ alert: true, autoPaused: true })),
    after: openLayer('unpause'),
  },
  {
    name: 'raise-paused',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: (page) => patchRelease(page, IDS.NEW, pausedRelease()),
    after: openLayer('raise'),
  },
  // Ramps (docs/designs/guarded-rollouts.md, section 9): the panel in each state, then every dialog and sheet.
  { name: 'release-ramp', path: `/r/${IDS.NEW}`, role: 'owner', before: withRamp(rampOf()) },
  {
    name: 'release-ramp-new',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withRamp(rampOf({ step: 0, reason: 'new', detail: null, checkedAt: null, stepFrom: 0 })),
  },
  {
    name: 'release-ramp-held',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withRamp(heldRamp(), pausedRelease({ alert: true })),
  },
  {
    name: 'release-ramp-ending',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withRamp(rampOf(), (body) => {
      body.release.state = 'stopped'
      body.release.enabled = false
    }),
  },
  {
    name: 'release-ramp-done',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withRamp(
      rampOf({
        state: 'done',
        step: 3,
        reason: null,
        detail: null,
        endReason: 'done',
        endedBy: 'guard',
        endedAt: '2026-12-04T07:00:00.000Z',
      }),
    ),
  },
  {
    name: 'channel-ramp',
    path: '/p/my-app/ios/production',
    role: 'owner',
    before: async (page) => {
      await page.route('**/v1/dash/releases?*', async (route) => {
        const response = await route.fetch({ headers: { ...route.request().headers(), 'x-torq-now': NOW } })
        const body = (await response.json()) as { releases: { id: string; ramp?: Ramp | null }[] }
        for (const release of body.releases) if (release.id === IDS.NEW) release.ramp = rampOf()
        await route.fulfill({ response, json: body })
      })
    },
  },
  {
    name: 'ramp-setup',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withCurrentRamps([]),
    after: openLayer('ramp-setup'),
  },
  {
    name: 'ramp-setup-replace',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withCurrentRamps([rampOf({ releaseId: IDS.PREVIOUS, step: 1, steps: [5, 25, 100] })]),
    after: openLayer('ramp-setup'),
  },
  {
    name: 'ramp-edit',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withRamp(rampOf()),
    after: openLayer('ramp-edit'),
  },
  {
    name: 'ramp-cancel',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withRamp(rampOf()),
    after: openLayer('ramp-cancel'),
  },
  {
    name: 'ramp-resume',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withRamp(heldRamp(), pausedRelease({ alert: true })),
    after: openLayer('ramp-resume'),
  },
  {
    name: 'unpause-ramp-held',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withRamp(heldRamp(), pausedRelease({ alert: true })),
    after: openFromMenu('unpause'),
  },
  {
    name: 'raise-ramp',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: withRamp(rampOf()),
    after: openLayer('raise'),
  },
  { name: 'rollback', path: '/p/my-app/ios/production', role: 'owner', after: openLayer('rollback') },
  {
    name: 'rollback-chosen',
    path: '/p/my-app/ios/production',
    role: 'owner',
    after: async (page) => {
      await openLayer('rollback')(page)
      await layer(page)
        .getByRole('radio', { name: /A specific release/ })
        .check()
    },
  },
  {
    name: 'actions',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    phoneOnly: true,
    // Without the alert, the bar's button is Actions…: the alert makes Pause the primary action.
    before: (page) =>
      patchRelease(page, IDS.NEW, (body) => {
        body.openAlert = null
      }),
    after: async (page) => {
      await page.locator('[data-action="actions"]:visible').click()
      await page.waitForTimeout(350)
    },
  },
  // Empty and error states.
  {
    name: 'projects-empty',
    path: '/',
    role: 'owner',
    before: (page) => mock(page, '**/v1/dash/projects', json({ projects: [] })),
  },
  {
    name: 'projects-error',
    path: '/',
    role: 'owner',
    before: (page) =>
      mock(page, '**/v1/dash/projects', json({ error: 'internal', message: 'The database is busy.' }, 500)),
    noAxe: false,
  },
  {
    name: 'channel-empty',
    path: '/p/my-app/ios/production',
    role: 'owner',
    before: async (page) => {
      await mock(
        page,
        '**/v1/dash/releases?*',
        json({ releases: [], activeOnDay: { day: '2026-12-04', total: 0, embedded: 0 } }),
      )
      await mock(page, '**/v1/dash/binaries?*', json({ binaries: [] }))
    },
  },
  {
    name: 'release-error',
    path: `/r/${IDS.NEW}`,
    role: 'owner',
    before: (page) =>
      mock(page, '**/v1/dash/releases/*', json({ error: 'internal', message: 'The database is busy.' }, 500)),
  },
  { name: 'notifications', path: '/notifications', role: 'owner', before: withNotify() },
  { name: 'notifications-empty', path: '/notifications', role: 'owner', before: withNotify({ workflows: [] }) },
  {
    name: 'notifications-error',
    path: '/notifications',
    role: 'owner',
    noAxe: true,
    before: async (page) => {
      await withNotify()(page)
      await mock(
        page,
        '**/v1/dash/notify/apps/*/workflows',
        json({ error: 'internal', message: 'The database is busy.' }, 500),
      )
    },
  },
  {
    name: 'notifications-workflow',
    path: '/notifications/workflows/order-shipped',
    role: 'owner',
    before: withNotify(),
  },
  { name: 'notifications-messages', path: '/notifications/messages', role: 'owner', before: withNotify() },
  {
    name: 'notifications-messages-empty',
    path: '/notifications/messages',
    role: 'owner',
    before: withNotify({ messages: [] }),
  },
  { name: 'notifications-message', path: '/notifications/messages/msg-2', role: 'owner', before: withNotify() },
  { name: 'notifications-installs', path: '/notifications/installs', role: 'owner', before: withNotify() },
  {
    name: 'notifications-installs-releaser',
    path: '/notifications/installs',
    role: 'owner',
    before: withNotify({ role: 'releaser' }),
  },
  {
    name: 'notifications-installs-empty',
    path: '/notifications/installs',
    role: 'owner',
    before: withNotify({ installs: [] }),
  },
  {
    name: 'notifications-send',
    path: '/notifications/send?workflow=order-shipped',
    role: 'owner',
    before: withNotify(),
  },
  { name: 'notifications-send-viewer', path: '/notifications/send', role: 'viewer', before: withNotify() },
  { name: 'notifications-settings', path: '/notifications/settings', role: 'owner', before: withNotify() },
  {
    name: 'notifications-settings-empty',
    path: '/notifications/settings',
    role: 'owner',
    before: withNotify({ credentials: [], keys: [], webhooks: [] }),
  },
  {
    name: 'notifications-settings-releaser',
    path: '/notifications/settings',
    role: 'owner',
    before: withNotify({ role: 'releaser' }),
  },
]

/** Waits until the page has settled: fonts loaded, no region still loading, charts drawn. */
export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle')
  await page.evaluate(() => document.fonts.ready)
  await page.waitForFunction(() => document.querySelectorAll('[aria-busy="true"]').length === 0, undefined, {
    timeout: 15_000,
  })
  await page.waitForTimeout(250)
}

/**
 * Waits until nothing fades or moves any more, except what never ends, and until that is drawn. The first page of a
 * browser that has just started can take a second to draw one frame. A fade then ends by the clock while its styles are
 * still those of its first frame, where axe finds too little contrast. So this waits for frames: an
 * `IntersectionObserver` answers in the next one. `requestAnimationFrame` does not, because `fixClock` replaces it.
 */
export const still = (page: Page) =>
  page.evaluate(async () => {
    const drawn = () =>
      new Promise<void>((done) => {
        new IntersectionObserver((_, observer) => {
          observer.disconnect()
          done()
        }).observe(document.documentElement)
      })
    const moving = () =>
      document
        .getAnimations()
        .some((one) => one.playState === 'running' && one.effect?.getComputedTiming().endTime !== Infinity)
    do await drawn()
    while (moving())
    await drawn()
  })

export async function open(page: Page, screen: Screen): Promise<void> {
  const context = page.context()
  await fixClock(context)
  if (screen.role) await signIn(context, screen.role)
  await screen.before?.(page)
  await page.goto(`${ORIGIN}${screen.path}`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  if (screen.pending) {
    await page.waitForSelector(screen.pending, { timeout: 15_000 })
    await page.evaluate(() => document.fonts.ready)
    await page.waitForTimeout(250)
  } else {
    await settle(page)
  }
  await screen.after?.(page)
  await still(page)
}
