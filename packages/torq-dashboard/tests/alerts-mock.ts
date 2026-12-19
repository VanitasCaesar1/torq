/**
 * A stand-in for the routes Settings → Alerts uses: `/v1/dash/alert-targets` (list, add, `PATCH`, `DELETE`,
 * Send test and Send again) and `GET`/`PATCH /v1/dash/settings` for the email sender. It answers the way the server does: a webhook's
 * secret comes back once from the add, no route returns a link or an address, a `PATCH` that changes nothing is a 200,
 * and a test the other side refuses is a 502. Every request it sees is kept in `calls`, and a write can be held until the
 * test lets it go. All the values here are made up.
 */
import type { Page, Route } from '@playwright/test'
import type { AlertTarget, CreateAlertTargetRequest, DashSettings, TargetSeverity } from 'torq-protocol'

/** A value shaped like a webhook secret, and worth nothing. A test looks for it everywhere it must not be. */
export const FAKE_SECRET = 'whsec_FAKE0fake1FAKE2fake3FAKE4fake5FAKE6fake7FAKE8fa'
/** The link a test types in, and then looks for everywhere it must not be. */
export const FAKE_HOOK = 'https://hooks.slack.test.example.com/services/FAKE0fake1/FAKE2fake3/FAKE4fake5FAKE6fake7'

const target = (t: Partial<AlertTarget> & Pick<AlertTarget, 'id' | 'kind' | 'name'>): AlertTarget => ({
  severities: ['alert'],
  enabled: true,
  createdBy: 'user:u-sam',
  lastError: null,
  lastErrorAt: null,
  undelivered: 0,
  ...t,
})

/** Four targets: a plain one, one that is failing, one that is off, and a webhook. None has a message not delivered. */
export const TARGETS: AlertTarget[] = [
  target({ id: 'tgt-releases', kind: 'slack', name: '#releases' }),
  target({
    id: 'tgt-oncall',
    kind: 'email',
    name: 'On-call',
    severities: ['alert', 'report'],
    lastError: 'http_500',
    lastErrorAt: '2026-12-05T10:42:00.000Z',
  }),
  target({ id: 'tgt-ops', kind: 'discord', name: 'Ops Discord', severities: ['report'], enabled: false }),
  target({ id: 'tgt-pager', kind: 'webhook', name: 'Pager hook' }),
]

/** `TARGETS` with some messages not delivered: 3 on #releases, 1 on the failing target, 2 on the one that is off. */
export const WITH_UNDELIVERED: AlertTarget[] = TARGETS.map((t) => ({
  ...t,
  undelivered: ({ 'tgt-releases': 3, 'tgt-oncall': 1, 'tgt-ops': 2 } as Record<string, number>)[t.id] ?? 0,
}))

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

type Kind = 'list' | 'create' | 'patch' | 'delete' | 'test' | 'resend' | 'settings' | 'save'

export interface AlertsMock {
  calls: Call[]
  targets: AlertTarget[]
  settings: DashSettings
  /** What the next request of that kind answers instead, once: a status. */
  fail: Partial<Record<Kind, number>>
  /** Holds the next request of that kind until the returned function is called. */
  hold: (kind: 'patch' | 'delete' | 'test' | 'create' | 'resend') => () => void
}

const answer = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
})

const refuse = (status: number, message = 'the database is busy') =>
  answer({ error: status === 502 ? 'bad_gateway' : 'unavailable', message }, status)

/** The writes the page sent, without the reads. */
export const written = (api: AlertsMock) => api.calls.filter((c) => c.method !== 'GET')

/** An address, or `Name <address>`: close enough to the server's check for the mocked tests. */
const looksLikeSender = (text: string) =>
  /^([^<>@\s]+@[^<>@\s]+\.[^<>@\s]+|[^<>]+ <[^<>@\s]+@[^<>@\s]+\.[^<>@\s]+>)$/.test(text)

export async function mockAlerts(
  page: Page,
  options: { targets?: AlertTarget[]; settings?: Partial<DashSettings> } = {},
): Promise<AlertsMock> {
  const gates: Partial<Record<'patch' | 'delete' | 'test' | 'create' | 'resend', Promise<void>>> = {}
  const state: AlertsMock = {
    calls: [],
    targets: (options.targets ?? TARGETS).map((t) => ({ ...t })),
    settings: { ...SETTINGS, ...options.settings },
    fail: {},
    hold: (kind) => {
      let release = () => {}
      gates[kind] = new Promise<void>((resolve) => (release = resolve))
      return release
    },
  }
  let next = 1
  const failure = (kind: Kind) => {
    const status = state.fail[kind]
    state.fail[kind] = undefined
    return status ? refuse(status, status === 502 ? 'the target did not take the message: http_500' : undefined) : null
  }
  const gate = async (kind: 'patch' | 'delete' | 'test' | 'create' | 'resend') => {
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
  const notFound = () => answer({ error: 'not_found', message: 'no such target' }, 404)

  await page.route(/\/v1\/dash\/alert-targets(\/[^/?]+(\/(test|resend))?)?$/, async (route) => {
    const request = route.request()
    const body = note(route)
    const path = new URL(request.url()).pathname.split('/').slice(4)
    const id = decodeURIComponent(path[0] ?? '')
    const method = request.method()

    if (method === 'GET') {
      return route.fulfill(failure('list') ?? answer({ targets: state.targets }))
    }
    if (method === 'POST' && path[1] === 'test') {
      await gate('test')
      const refused = failure('test')
      if (refused) return route.fulfill(refused)
      return route.fulfill(state.targets.some((t) => t.id === id) ? answer({ ok: true }) : notFound())
    }
    if (method === 'POST' && path[1] === 'resend') {
      await gate('resend')
      const refused = failure('resend')
      if (refused) return route.fulfill(refused)
      const found = state.targets.find((t) => t.id === id)
      if (!found) return route.fulfill(notFound())
      if (!found.enabled)
        return route.fulfill(answer({ error: 'conflict', message: 'switch the target on first' }, 409))
      // At most 50 at a time, as the server queues. What was queued is no longer undelivered.
      const queued = Math.min(50, found.undelivered)
      found.undelivered -= queued
      return route.fulfill(answer({ queued }))
    }
    if (method === 'POST') {
      await gate('create')
      const refused = failure('create')
      if (refused) return route.fulfill(refused)
      const input = body as unknown as CreateAlertTargetRequest
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      const bad = (message: string) => route.fulfill(answer({ error: 'invalid_request', message }, 400))
      if (!['slack', 'discord', 'webhook', 'email'].includes(input.kind)) return bad('kind must be one of the four')
      if (name === '' || Array.from(name).length > 60) return bad('name must be 1 to 60 characters')
      if (input.kind === 'email') {
        const list = (input as { addresses?: unknown }).addresses
        if (!Array.isArray(list) || list.length < 1 || list.length > 5) return bad('addresses must be 1 to 5')
      } else if (typeof (input as { url?: unknown }).url !== 'string' || !input.url.startsWith('https://')) {
        return bad('url must be an https: link to a public host')
      }
      const severities: TargetSeverity[] = input.severities ?? ['alert']
      const created = target({
        id: `tgt-new-${next++}`,
        kind: input.kind,
        name,
        severities,
      })
      state.targets = [...state.targets, created]
      return route.fulfill(answer({ target: created, ...(input.kind === 'webhook' ? { secret: FAKE_SECRET } : {}) }))
    }

    const current = state.targets.find((t) => t.id === id)
    if (method === 'PATCH') {
      await gate('patch')
      const refused = failure('patch')
      if (refused) return route.fulfill(refused)
      if (!current) return route.fulfill(notFound())
      if (typeof body.enabled === 'boolean') current.enabled = body.enabled
      if (Array.isArray(body.severities)) {
        current.severities = (['alert', 'report'] as const).filter((s) => (body.severities as string[]).includes(s))
      }
      return route.fulfill(answer({ target: current }))
    }
    if (method === 'DELETE') {
      await gate('delete')
      const refused = failure('delete')
      if (refused) return route.fulfill(refused)
      if (!current) return route.fulfill(notFound())
      state.targets = state.targets.filter((t) => t.id !== id)
      return route.fulfill(answer({ ok: true }))
    }
    return route.fallback()
  })

  await page.route(/\/v1\/dash\/settings$/, async (route) => {
    const request = route.request()
    const body = note(route)
    if (request.method() === 'GET') return route.fulfill(failure('settings') ?? answer(state.settings))
    if (request.method() !== 'PATCH') return route.fallback()
    const refused = failure('save')
    if (refused) return route.fulfill(refused)
    if ('emailFrom' in body) {
      const from = body.emailFrom
      if (from !== null && (typeof from !== 'string' || !looksLikeSender(from))) {
        return route.fulfill(
          answer({ error: 'invalid_request', message: 'emailFrom must be an email address, or null to clear it' }, 400),
        )
      }
      state.settings = { ...state.settings, emailFrom: from as string | null }
    }
    return route.fulfill(answer(state.settings))
  })

  return state
}
