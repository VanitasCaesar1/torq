/**
 * A stand-in for the notification routes the console calls (`/v1/dash/notify/apps/:appId/…`) and for the one thing
 * that turns the pages on: `GET /v1/dash/me` answering `deployment.features.notifications`. A Docker server with a
 * valid `TORQ_SECRETS_KEY` reports it true and a Cloudflare server reports it false. These tests do not depend on the
 * server under them: `mockNotify` turns it on here, and `mockNotifyOff` turns it off. The mock answers the way the notification server does: a page of messages
 * with a `next` cursor, a credential's fingerprint and breaker, a webhook's secret once and its host only, a trigger
 * for an audience answered `202` with no runs and resolved by `GET …/triggers/:id`, and one over 1,000 recipients
 * refused unless the sender confirmed a count close to it. Every request it sees is kept in `calls`. All the values
 * here are made up.
 */
import type { Page, Route } from '@playwright/test'
import type {
  MeResponse,
  NotifyCredential,
  NotifyInstall,
  NotifyMessage,
  NotifyUserKey,
  NotifyWebhook,
  NotifyWorkflowVersion,
  Role,
} from 'torq-protocol'

/** A value shaped like a webhook secret, and worth nothing. A test looks for it everywhere it must not be. */
export const FAKE_WEBHOOK_SECRET = 'whsec_FAKE0fake1FAKE2fake3FAKE4fake5FAKE6fake7FAKE8fa'
/** The key text a test types in, and then looks for everywhere it must not be. */
export const FAKE_P8 =
  '-----BEGIN PRIVATE KEY-----\nFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE\n-----END PRIVATE KEY-----'
export const FAKE_PUBLIC_KEY =
  '-----BEGIN PUBLIC KEY-----\nFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE\n-----END PUBLIC KEY-----'
/** What the server would return for the fake key. */
export const FINGERPRINT = '3f9a1c7e5b2d8046'

const day = (text: string) => `2026-12-0${text}`

const SAMPLE_DEFINITION = (version: number) => ({
  key: 'order-shipped',
  app: 'my-app',
  category: 'orders',
  sample: { data: { orderId: '1042', item: 'Blue shirt' }, recipient: { name: 'Sam' } },
  steps: [
    {
      type: 'push',
      title: version === 1 ? 'Order shipped' : 'Order {{ data.orderId }} shipped',
      body: version === 1 ? 'Your order is on its way.' : '{{ data.item }} is on its way, {{ recipient.name }}.',
    },
    { type: 'inbox', title: 'Order {{ data.orderId }} shipped', body: 'Track it in the app.' },
  ],
})

const versionOf = (version: number, at: string): NotifyWorkflowVersion => ({
  version,
  hash: `sha256-${version}7f3c0a9e5d1b44${version}`,
  definition: SAMPLE_DEFINITION(version),
  createdAt: at,
})

export const WORKFLOWS = [
  { key: 'order-shipped', version: 2, active: true, category: 'orders' },
  { key: 'weekly-digest', version: 1, active: true, category: 'marketing' },
  { key: 'old-promo', version: 4, active: false, category: null },
]

const message = (m: Partial<NotifyMessage> & Pick<NotifyMessage, 'id' | 'recipient' | 'status'>): NotifyMessage => ({
  runId: 'run-1',
  workflow: 'order-shipped',
  channel: 'push',
  reason: null,
  title: 'Order 1042 shipped',
  createdAt: '2026-12-05T11:40:00.000Z',
  openedAt: null,
  ...m,
})

export const MESSAGES: NotifyMessage[] = [
  message({
    id: 'msg-1',
    recipient: 'u:sam',
    status: 'sent',
    createdAt: '2026-12-05T11:50:00.000Z',
    openedAt: '2026-12-05T11:52:00.000Z',
  }),
  message({
    id: 'msg-2',
    recipient: 'u:priya',
    status: 'undelivered',
    reason: 'token_unregistered',
    createdAt: '2026-12-05T11:40:00.000Z',
  }),
  message({
    id: 'msg-3',
    recipient: 'i:ins-3',
    status: 'queued',
    title: 'Weekly digest',
    workflow: 'weekly-digest',
    createdAt: '2026-12-05T11:30:00.000Z',
  }),
  message({
    id: 'msg-4',
    recipient: 'u:sam',
    status: 'skipped',
    reason: 'preference_off',
    channel: 'inbox',
    title: null,
    createdAt: '2026-12-04T09:00:00.000Z',
  }),
  message({ id: 'msg-5', recipient: 'u:lee', status: 'bounced', createdAt: '2026-12-03T09:00:00.000Z' }),
]

const install = (i: Partial<NotifyInstall> & Pick<NotifyInstall, 'installId'>): NotifyInstall => ({
  platform: 'ios',
  framework: 'nitro-ui',
  sdkVersion: '0.6.0',
  provider: 'apns',
  hasToken: true,
  tokenKind: 'token',
  apnsEnvironment: 'production',
  userId: null,
  permission: 'granted',
  locale: 'en-GB',
  timezone: 'UTC',
  channel: 'production',
  binaryVersion: '2.3.0',
  updateId: null,
  createdAt: '2026-11-20T09:00:00.000Z',
  updatedAt: '2026-12-05T08:00:00.000Z',
  lastLaunchDay: '2026-12-05',
  tokenError: null,
  ...i,
})

export const INSTALLS: NotifyInstall[] = [
  install({ installId: 'ins-1', userId: 'sam' }),
  install({ installId: 'ins-2', userId: 'sam', platform: 'android', provider: 'fcm', binaryVersion: '2.2.1' }),
  install({ installId: 'ins-3', permission: 'denied', hasToken: false }),
  install({ installId: 'ins-4', userId: 'priya', tokenError: 'unregistered', lastLaunchDay: '2026-11-30' }),
]

/** An APNs credential whose breaker is open (the provider refused the key), and an FCM one that works. */
export const CREDENTIALS: NotifyCredential[] = [
  {
    provider: 'apns',
    environment: 'all',
    meta: { keyId: 'FAKEKEY123', teamId: 'FAKETEAM12', topic: 'com.example.fake' },
    fingerprint: '0a1b2c3d4e5f6071',
    breaker: { state: 'open', reason: 'credential_rejected' },
    unreadable: false,
    createdAt: '2026-11-10T09:00:00.000Z',
  },
  {
    provider: 'fcm',
    environment: 'all',
    meta: { projectId: 'fake-project', clientEmail: 'push@fake-project.iam.example.com' },
    fingerprint: '9f8e7d6c5b4a3921',
    breaker: { state: 'closed', reason: null },
    unreadable: false,
    createdAt: '2026-11-10T09:00:00.000Z',
  },
]

export const KEYS: NotifyUserKey[] = [
  { kid: 'k-2026-12', createdAt: '2026-12-01T09:00:00.000Z', retiredAt: null },
  { kid: 'k-2026-09', createdAt: '2026-09-01T09:00:00.000Z', retiredAt: '2026-12-01T09:00:00.000Z' },
]

export const WEBHOOKS: NotifyWebhook[] = [
  {
    id: 'hook-1',
    url: 'hooks.example.com',
    events: ['message.sent', 'message.undelivered', 'run.failed'],
    enabled: true,
    lastError: null,
    lastErrorAt: null,
    createdAt: '2026-11-15T09:00:00.000Z',
  },
  {
    id: 'hook-2',
    url: 'pager.example.com',
    events: ['run.failed'],
    enabled: true,
    lastError: 'http_500',
    lastErrorAt: '2026-12-05T10:42:00.000Z',
    createdAt: '2026-11-16T09:00:00.000Z',
  },
]

export interface Call {
  method: string
  path: string
  body: unknown
}

export interface NotifyMock {
  calls: Call[]
  /** Each trigger's `Idempotency-Key`, in order. */
  idempotencyKeys: string[]
  credentials: NotifyCredential[]
  keys: NotifyUserKey[]
  webhooks: NotifyWebhook[]
  installs: NotifyInstall[]
  /** The recipients and installs an audience count answers, whatever the audience. */
  audience: { recipients: number; installs: number }
  /** The list's requests fail with this status until a test clears it. */
  fail: { messages?: number; workflows?: number }
}

export interface MockOptions {
  /** Whose view: a releaser can send but can't manage settings or erase; a viewer only reads. */
  role?: Role
  audience?: { recipients: number; installs: number }
  /** Replaces the lists. */
  messages?: NotifyMessage[]
  workflows?: typeof WORKFLOWS
  installs?: NotifyInstall[]
  credentials?: NotifyCredential[]
  keys?: NotifyUserKey[]
  webhooks?: NotifyWebhook[]
}

const answer = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
})

const none = () => ({ status: 204, body: '' })

/** Messages per page: two, so a short list still has a second page. */
const PAGE = 3

/** Reports notifications off in `/me`, as a Cloudflare server or a Docker server with no valid key answers. */
export async function mockNotifyOff(page: Page): Promise<void> {
  await page.route('**/v1/dash/me', async (route) => {
    const response = await route.fetch()
    const body = (await response.json()) as MeResponse
    body.deployment.features = { notifications: false }
    await route.fulfill({ response, json: body })
  })
}

/**
 * Turns notifications on for the console (`/me`'s feature flag, and the role if it is changed) and answers the
 * notification routes. Call it before the page loads.
 */
export async function mockNotify(page: Page, options: MockOptions = {}): Promise<NotifyMock> {
  const messages = options.messages ?? MESSAGES
  const workflows = options.workflows ?? WORKFLOWS
  const state: NotifyMock = {
    calls: [],
    idempotencyKeys: [],
    credentials: [...(options.credentials ?? CREDENTIALS)],
    keys: [...(options.keys ?? KEYS)],
    webhooks: [...(options.webhooks ?? WEBHOOKS)],
    installs: [...(options.installs ?? INSTALLS)],
    audience: options.audience ?? { recipients: 240, installs: 310 },
    fail: {},
  }
  const triggers = new Map<
    string,
    { audience: boolean; recipients: number; installs: number; confirm: number | null }
  >()
  let issued = 0

  await page.route('**/v1/dash/me', async (route) => {
    const response = await route.fetch()
    const body = (await response.json()) as MeResponse
    body.deployment.features = { notifications: true }
    if (options.role && body.member) body.member.role = options.role
    await route.fulfill({ response, json: body })
  })

  await page.route(/\/v1\/dash\/notify\/apps\/[^/]+\//, async (route: Route) => {
    const request = route.request()
    const url = new URL(request.url())
    const rest = url.pathname.replace(/^\/v1\/dash\/notify\/apps\/[^/]+/, '')
    const method = request.method()
    const body = request.postData() ? (JSON.parse(request.postData()!) as Record<string, unknown>) : null
    state.calls.push({ method, path: rest, body })
    const idempotencyKey = request.headers()['idempotency-key']
    if (idempotencyKey) state.idempotencyKeys.push(idempotencyKey)
    const param = (name: string) => url.searchParams.get(name)
    const part = (index: number) => decodeURIComponent(rest.split('/')[index] ?? '')

    if (method === 'GET' && rest === '/workflows') {
      if (state.fail.workflows) {
        const status = state.fail.workflows
        return route.fulfill(answer({ error: 'internal', message: 'The database is busy.' }, status))
      }
      return route.fulfill(answer({ items: workflows }))
    }
    if (method === 'GET' && /^\/workflows\/[^/]+$/.test(rest)) {
      const found = workflows.find((w) => w.key === part(2))
      if (!found) return route.fulfill(answer({ error: 'workflow', message: 'no such workflow' }, 404))
      const versions = Array.from({ length: found.version }, (_, i) =>
        versionOf(i + 1, `2026-1${i === 0 ? '1' : '2'}-0${i + 1}T09:00:00.000Z`),
      )
      return route.fulfill(answer({ head: { version: found.version, active: found.active }, versions }))
    }

    if (method === 'GET' && rest === '/messages') {
      if (state.fail.messages) {
        const status = state.fail.messages
        return route.fulfill(answer({ error: 'internal', message: 'The database is busy.' }, status))
      }
      const matching = messages
        .filter((m) => !param('workflow') || m.workflow === param('workflow'))
        .filter((m) => !param('status') || m.status === param('status'))
        .filter((m) => !param('recipient') || m.recipient === param('recipient'))
      const from = Number(param('cursor') ?? 0)
      const items = matching.slice(from, from + PAGE)
      return route.fulfill(answer({ items, next: from + PAGE < matching.length ? String(from + PAGE) : null }))
    }
    if (method === 'GET' && /^\/messages\/[^/]+$/.test(rest)) {
      const found = messages.find((m) => m.id === part(2))
      if (!found) return route.fulfill(answer({ error: 'message', message: 'no such message' }, 404))
      return route.fulfill(
        answer({
          id: found.id,
          status: found.status,
          reason: found.reason,
          title: found.title,
          body: 'Your order is on its way.',
          createdAt: found.createdAt,
          deliveries:
            found.channel === 'inbox'
              ? []
              : [
                  {
                    installId: 'ins-1',
                    provider: 'apns',
                    status: found.status,
                    reason: found.reason,
                    attempts: 2,
                    sentAt: found.status === 'sent' ? found.createdAt : null,
                  },
                  {
                    installId: 'ins-2',
                    provider: 'fcm',
                    status: 'sent',
                    reason: null,
                    attempts: 1,
                    sentAt: found.createdAt,
                  },
                ],
        }),
      )
    }

    if (method === 'GET' && rest === '/installs') {
      const items = state.installs
        .filter((i) => !param('user') || i.userId === param('user'))
        .filter((i) => !param('install') || i.installId === param('install'))
      return route.fulfill(answer({ items, next: null }))
    }
    if (method === 'DELETE' && /^\/installs\/[^/]+$/.test(rest)) {
      state.installs = state.installs.filter((i) => i.installId !== part(2))
      return route.fulfill(none())
    }
    if (method === 'DELETE' && /^\/users\/[^/]+$/.test(rest)) {
      state.installs = state.installs.filter((i) => i.userId !== part(2))
      return route.fulfill(none())
    }

    if (method === 'GET' && rest === '/credentials') return route.fulfill(answer({ items: state.credentials }))
    if (method === 'PUT' && /^\/credentials\/(apns|fcm)$/.test(rest)) {
      const provider = part(2) as 'apns' | 'fcm'
      const made: NotifyCredential = {
        provider,
        environment: provider === 'apns' ? ((body?.environment as NotifyCredential['environment']) ?? 'all') : 'all',
        meta:
          provider === 'apns'
            ? { keyId: String(body?.keyId), teamId: String(body?.teamId), topic: String(body?.topic) }
            : { projectId: 'fake-project', clientEmail: 'push@fake-project.iam.example.com' },
        fingerprint: FINGERPRINT,
        // A key just uploaded is a new attempt: the breaker closes.
        breaker: { state: 'closed', reason: null },
        unreadable: false,
        createdAt: '2026-12-05T12:00:00.000Z',
      }
      // As the server: one key per provider and environment (`INSERT OR REPLACE`), so a sandbox key leaves `all` alone.
      state.credentials = [
        ...state.credentials.filter((c) => c.provider !== provider || c.environment !== made.environment),
        made,
      ]
      return route.fulfill(answer({ fingerprint: FINGERPRINT }))
    }
    if (method === 'DELETE' && /^\/credentials\/[^/]+$/.test(rest)) {
      state.credentials = state.credentials.filter((c) => c.provider !== part(2))
      return route.fulfill(none())
    }

    if (method === 'GET' && rest === '/keys') return route.fulfill(answer({ items: state.keys }))
    if (method === 'POST' && rest === '/keys') {
      const kid = `k-new-${state.keys.length}`
      state.keys = [{ kid, createdAt: '2026-12-05T12:00:00.000Z', retiredAt: null }, ...state.keys]
      return route.fulfill(answer({ kid }))
    }
    if (method === 'POST' && /^\/keys\/[^/]+\/retire$/.test(rest)) {
      state.keys = state.keys.map((k) => (k.kid === part(2) ? { ...k, retiredAt: '2026-12-05T12:00:00.000Z' } : k))
      return route.fulfill(none())
    }

    if (method === 'GET' && rest === '/webhooks') return route.fulfill(answer({ items: state.webhooks }))
    if (method === 'POST' && rest === '/webhooks') {
      const host = new URL(String(body?.url)).host
      const id = `hook-new-${state.webhooks.length}`
      state.webhooks = [
        ...state.webhooks,
        {
          id,
          url: host,
          events: body?.events as string[],
          enabled: true,
          lastError: null,
          lastErrorAt: null,
          createdAt: '2026-12-05T12:00:00.000Z',
        },
      ]
      return route.fulfill(answer({ id, secret: FAKE_WEBHOOK_SECRET }))
    }
    if (method === 'DELETE' && /^\/webhooks\/[^/]+$/.test(rest)) {
      state.webhooks = state.webhooks.filter((h) => h.id !== part(2))
      return route.fulfill(none())
    }
    if (method === 'POST' && /^\/webhooks\/[^/]+\/test$/.test(rest)) return route.fulfill(answer({ status: 200 }))

    if (method === 'POST' && rest === '/audience/count') return route.fulfill(answer(state.audience))
    if (method === 'POST' && /^\/workflows\/[^/]+\/trigger$/.test(rest)) {
      const key = part(2)
      const found = workflows.find((w) => w.key === key)
      if (!found) return route.fulfill(answer({ error: 'workflow', message: 'no such workflow' }, 404))
      if (!found.active)
        return route.fulfill(answer({ error: 'workflow_inactive', message: 'this workflow is switched off' }, 409))
      const id = `trg-${++issued}`
      const recipients = body?.recipients as unknown[] | undefined
      if (recipients) {
        triggers.set(id, { audience: false, recipients: recipients.length, installs: recipients.length, confirm: null })
        return route.fulfill(
          answer({ triggerId: id, runs: recipients.length, skipped: { unknownUser: 0, noInstall: 0 } }, 202),
        )
      }
      triggers.set(id, {
        audience: true,
        ...state.audience,
        confirm: typeof body?.confirm === 'number' ? body.confirm : null,
      })
      return route.fulfill(answer({ triggerId: id }, 202))
    }
    if (method === 'GET' && /^\/triggers\/[^/]+$/.test(rest)) {
      const found = triggers.get(part(2))
      if (!found) return route.fulfill(answer({ error: 'trigger', message: 'no such trigger' }, 404))
      // The server refuses an audience over 1,000 whose `confirm` is missing or more than 10% under the count.
      if (found.recipients > 1000 && (found.confirm === null || found.recipients > found.confirm * 1.1)) {
        return route.fulfill(
          answer({
            status: 'refused',
            counts: { recipients: found.recipients, installs: found.installs, unknownUsers: 0, noInstalls: 0 },
            reason: 'audience_grew',
          }),
        )
      }
      return route.fulfill(
        answer({
          status: 'ready',
          counts: { recipients: found.recipients, installs: found.installs, unknownUsers: 0, noInstalls: 0 },
        }),
      )
    }

    return route.fallback()
  })
  return state
}

/** The days in the fixtures, for a test that names one. */
export const DAY = day
