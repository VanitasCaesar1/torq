/**
 * The screens the browser tests walk: each has an address, a role to sign in as (or none), and what to wait for. The
 * screenshot, axe and reflow tests all read this one list, so a new screen is added once.
 */
import type { BrowserContext, Page, Route } from '@playwright/test'
import type { ProjectsResponse, ReleaseResponse } from 'torq-protocol'
import { IDS, LINKS, NOW, SESSIONS } from './fixtures/seed'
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
  /** Only exists under 640 px (the phone's Actions… sheet). */
  phoneOnly?: boolean
}

const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) })

export const mock = async (page: Page, pattern: string, answer: ReturnType<typeof json>): Promise<void> => {
  await page.route(pattern, (route) => route.fulfill(answer))
}

/**
 * The story's open alert, #12 on ios/production's new release, the one the audit says opened at 11:46. The server has
 * no items yet (alerts arrive with the inbox), so its answers are changed here: the projects list carries the open
 * item, and the release carries `openAlert`. The screenshots then show the strip, the tile badge, the row's critical
 * edge and the Alert badge, which is what the fixture's audit row and chart mark already promise.
 */
export const withOpenAlert = async (page: Page): Promise<void> => {
  const headers = (route: Route) => ({ ...route.request().headers(), 'x-torq-now': NOW })
  await page.route('**/v1/dash/projects', async (route) => {
    const response = await route.fetch({ headers: headers(route) })
    const body = (await response.json()) as ProjectsResponse
    for (const project of body.projects) {
      for (const channel of project.channels) {
        if (channel.live?.releaseId === IDS.NEW) channel.openItems = 1
      }
    }
    await route.fulfill({ response, json: body })
  })
  await patchRelease(page, IDS.NEW, (body) => {
    body.openAlert = { number: 12, autoPausedAt: null }
  })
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

/** The release page as a paused release, with the open alert and the check's auto-pause the server can't make yet. */
export const pausedRelease =
  (options: { alert?: boolean; autoPaused?: boolean } = {}) =>
  (body: ReleaseResponse) => {
    body.release.state = 'paused'
    body.release.paused = true
    body.openAlert = options.alert
      ? { number: 12, autoPausedAt: options.autoPaused ? '2026-12-05T11:46:00.000Z' : null }
      : null
  }

const IN_SHEET = new Set(['stop', 'pause', 'raise', 'unpause', 'enable'])

/**
 * Opens an action the way a member does at this width: the page's own button, else the phone's `Actions…` sheet, else the
 * `…` menu.
 */
export async function trigger(page: Page, id: string): Promise<void> {
  const direct = page.locator(`[data-action="${id}"]:visible`)
  if ((await direct.count()) > 0) return direct.first().click()
  const actions = page.locator('[data-action="actions"]:visible')
  if (IN_SHEET.has(id) && (await actions.count()) > 0) {
    await actions.click()
    return page.locator(`[data-action-item="${id}"]`).click()
  }
  await page.locator('[data-action="more"]:visible').first().click()
  await page.locator(`[data-action-item="${id}"]`).click()
}

/** The open dialog or sheet. */
export const layer = (page: Page) => page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first()

/** Opens an action and waits for its layer to have arrived and the page behind to be still. */
export const openLayer = (id: string) => async (page: Page) => {
  await trigger(page, id)
  await layer(page).waitFor()
  await page.waitForTimeout(350)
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
  { name: 'projects', path: '/', role: 'owner', before: withOpenAlert },
  { name: 'project', path: '/p/my-app', role: 'owner', before: withOpenAlert },
  { name: 'channel', path: '/p/my-app/ios/production', role: 'owner' },
  { name: 'release', path: `/r/${IDS.NEW}`, role: 'owner', before: withOpenAlert },
  { name: 'release-no-count', path: `/r/${IDS.OTHER_NEW}`, role: 'owner' },
  { name: 'settings-deployment', path: '/settings/deployment', role: 'owner' },
  { name: 'settings-deployment-viewer', path: '/settings/deployment', role: 'viewer' },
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
  { name: 'not-found', path: '/nothing/here', role: 'owner' },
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

export async function open(page: Page, screen: Screen): Promise<void> {
  const context = page.context()
  await fixClock(context)
  if (screen.role) await signIn(context, screen.role)
  await screen.before?.(page)
  await page.goto(`${ORIGIN}${screen.path}`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
  await screen.after?.(page)
}
