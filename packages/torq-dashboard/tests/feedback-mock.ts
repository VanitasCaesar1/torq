/**
 * A stand-in for the routes Settings → Projects and Settings → Feedback use: `GET /v1/dash/projects`,
 * `PUT /v1/dash/projects/:appId`, and `GET`/`PATCH /v1/dash/settings`. It answers the way the server does (a name is 1
 * to 60 characters or null, a limit is a whole number of 1 or more, the error budget is 0 to 50,000, an unknown
 * project is a 404), keeps every request
 * in
 * `calls`, and can hold a write until the test lets it go, so a test can look at the page while the server is still
 * thinking. All the values here are made up.
 */
import type { Page, Route } from '@playwright/test'
import type { DashSettings, ProjectChannel, ProjectResponse, ProjectsResponse } from 'torq-protocol'

type Project = ProjectsResponse['projects'][number]

const channel = (platform: 'ios' | 'android', name: string): ProjectChannel => ({
  platform,
  channel: name,
  live: null,
  rollingOut: [],
  openItems: 0,
  openAlerts: 0,
})

/** `my-app` has no name and feedback on; `field-app` has a name and feedback off. */
export const PROJECTS: Project[] = [
  {
    appId: 'my-app',
    name: null,
    feedbackEnabled: true,
    errorReports: true,
    channels: [channel('ios', 'production'), channel('ios', 'staging'), channel('android', 'production')],
  },
  {
    appId: 'field-app',
    name: 'Field app',
    feedbackEnabled: false,
    errorReports: true,
    channels: [channel('ios', 'production'), channel('android', 'production')],
  },
]

export const SETTINGS: DashSettings = {
  name: 'Acme releases',
  retentionDays: 180,
  emailFrom: null,
  feedbackDailyReports: 500,
  feedbackDailyBytes: 209_715_200,
  errorDaily: 2000,
  launchNewBinaries: 1000,
  launchNewEmbeddedRows: 5000,
}

export interface Call {
  method: string
  path: string
  body: unknown
}

type Kind = 'projects' | 'put' | 'settings' | 'patch'

export interface FeedbackMock {
  calls: Call[]
  projects: Project[]
  settings: DashSettings
  /** What the next request of that kind answers instead, once: a status. */
  fail: Partial<Record<Kind, number>>
  /** Holds the next request of that kind until the returned function is called. */
  hold: (kind: 'put' | 'patch') => () => void
}

const answer = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
})

const refuse = (status: number) => answer({ error: 'unavailable', message: 'the database is busy' }, status)

/** The writes the page sent, without the reads. */
export const written = (api: FeedbackMock) => api.calls.filter((c) => c.method !== 'GET')

export async function mockFeedbackSettings(
  page: Page,
  options: { projects?: Project[]; settings?: Partial<DashSettings> } = {},
): Promise<FeedbackMock> {
  const gates: Partial<Record<'put' | 'patch', Promise<void>>> = {}
  const state: FeedbackMock = {
    calls: [],
    projects: (options.projects ?? PROJECTS).map((p) => ({ ...p })),
    settings: { ...SETTINGS, ...options.settings },
    fail: {},
    hold: (kind) => {
      let release = () => {}
      gates[kind] = new Promise<void>((resolve) => (release = resolve))
      return release
    },
  }
  const failure = (kind: Kind) => {
    const status = state.fail[kind]
    state.fail[kind] = undefined
    return status ? refuse(status) : null
  }
  /** Waits for the test to let the write go, once. */
  const gate = async (kind: 'put' | 'patch') => {
    const held = gates[kind]
    gates[kind] = undefined
    if (held) await held
  }
  const note = (route: Route) => {
    const request = route.request()
    const text = request.postData()
    state.calls.push({
      method: request.method(),
      path: new URL(request.url()).pathname,
      body: text ? (JSON.parse(text) as unknown) : null,
    })
    return text ? (JSON.parse(text) as Record<string, unknown>) : {}
  }

  await page.route(/\/v1\/dash\/projects(\/[^/?]+)?$/, async (route) => {
    const request = route.request()
    const body = note(route)
    if (request.method() === 'GET') return route.fulfill(failure('projects') ?? answer({ projects: state.projects }))
    if (request.method() !== 'PUT') return route.fallback()
    await gate('put')
    const refused = failure('put')
    if (refused) return route.fulfill(refused)
    const appId = decodeURIComponent(new URL(request.url()).pathname.split('/').pop()!)
    const project = state.projects.find((p) => p.appId === appId)
    if (!project) return route.fulfill(answer({ error: 'not_found', message: 'no such project' }, 404))
    if ('name' in body) {
      const name = body.name
      if (name !== null && (typeof name !== 'string' || name.trim() === '' || Array.from(name.trim()).length > 60)) {
        return route.fulfill(
          answer({ error: 'invalid_request', message: 'name must be 1 to 60 characters, or null to clear it' }, 400),
        )
      }
      project.name = name === null ? null : (name as string).trim()
    }
    if (typeof body.feedbackEnabled === 'boolean') project.feedbackEnabled = body.feedbackEnabled
    if (typeof body.errorReports === 'boolean') project.errorReports = body.errorReports
    const saved: ProjectResponse = {
      appId,
      name: project.name,
      feedbackEnabled: project.feedbackEnabled,
      errorReports: project.errorReports,
    }
    return route.fulfill(answer(saved))
  })

  await page.route(/\/v1\/dash\/settings$/, async (route) => {
    const request = route.request()
    const body = note(route)
    if (request.method() === 'GET') return route.fulfill(failure('settings') ?? answer(state.settings))
    if (request.method() !== 'PATCH') return route.fallback()
    await gate('patch')
    const refused = failure('patch')
    if (refused) return route.fulfill(refused)
    for (const [key, value] of Object.entries(body)) {
      if (key === 'retentionDays' || key === 'feedbackDailyReports' || key === 'feedbackDailyBytes') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
          return route.fulfill(
            answer({ error: 'invalid_request', message: `${key} must be a whole number, 1 or more` }, 400),
          )
        }
        state.settings = { ...state.settings, [key]: value }
      } else if (key === 'errorDaily') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 50_000) {
          return route.fulfill(
            answer({ error: 'invalid_request', message: 'errorDaily must be a whole number, 0 to 50,000' }, 400),
          )
        }
        state.settings = { ...state.settings, errorDaily: value }
      } else if (key === 'launchNewBinaries' || key === 'launchNewEmbeddedRows') {
        const max = key === 'launchNewBinaries' ? 100_000 : 1_000_000
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
          return route.fulfill(
            answer({ error: 'invalid_request', message: `${key} must be a whole number, 1 to ${max}` }, 400),
          )
        }
        state.settings = { ...state.settings, [key]: value }
      } else if (key === 'name' && typeof value === 'string') {
        state.settings = { ...state.settings, name: value }
      }
    }
    return route.fulfill(answer(state.settings))
  })

  return state
}
