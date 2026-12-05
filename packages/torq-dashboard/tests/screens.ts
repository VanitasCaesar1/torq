/**
 * The screens the browser tests walk: each has an address, a role to sign in as (or none), and what to wait for. The
 * screenshot, axe and reflow tests all read this one list, so a new screen is added once.
 */
import type { BrowserContext, Page, Route } from '@playwright/test'
import type { ProjectsResponse, ReleaseResponse } from 'torq-protocol'
import { IDS, LINKS, NOW, SESSIONS } from './fixtures/seed'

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
  await page.route(`**/v1/dash/releases/${IDS.NEW}?*`, async (route) => {
    const response = await route.fetch({ headers: headers(route) })
    const body = (await response.json()) as ReleaseResponse
    body.openAlert = { number: 12 }
    await route.fulfill({ response, json: body })
  })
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
  { name: 'not-found', path: '/nothing/here', role: 'owner' },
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
