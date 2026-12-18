// The notification routes (notifications.md, section 9), served by the Docker entry only: `src/bun.ts` matches
// `/v1/notify/` and `/v1/dash/notify/` before the device and console handlers, and nothing in the Workers imports this
// folder, so `worker.js` and `console.js` do not grow (`scripts/size-check.ts` proves it).
//
// Three kinds of route share this file:
//   device routes   `/v1/notify/installs`, `/v1/notify/identify`: the install secret and, to identify, a user token
//   backend routes  `/v1/notify/apps/:appId/…`: a bearer token (service, personal or admin), never a cookie
//   console routes  `/v1/dash/notify/apps/:appId/…`: the same handlers, through `handleDash`'s checks in its order
import type { Database } from 'bun:sqlite'
import { ValidationError, SLUG, type NotifyMessageResponse } from 'torq-protocol'
import { readCapped } from '../body-cap'
import { requestNow } from '../clock'
import { withSecurityHeaders } from '../console'
import { withCookies } from '../cookies'
import { readObject } from '../dash-team'
import type { ConsoleEnv, DeviceEnv } from '../env'
import { HttpError, errorResponse, json } from '../http'
import { actorOf, can, type Action, type Principal } from '../permissions'
import { clientIp, limitKey } from '../rate-limit'
import { requireBrowserRules } from '../request-rules'
import { authenticate } from '../session'
import { createRateLimit } from '../adapters/rate-limit-memory'
import { countAudience, parseAudience } from './audience'
import { listCredentials, putApns, putFcm, removeCredential } from './credentials'
import { enqueueTestPush } from './engine'
import { eraseInstall, eraseUser, type Erased } from './erase'
import { NotifyHttpError, notifyError } from './errors'
import { recordEvent } from './events'
import {
  SECRET_HEADER,
  createLaunchMap,
  identify,
  listInstalls,
  parseRegistration,
  readInstallIds,
  registerInstall,
  signOut,
  verifyInstall,
  type LaunchMap,
} from './installs'
import { changeStatus, listInbox, parseInboxQuery, parseStatusChange } from './inbox'
import { addKey, listKeys, retireKey } from './keys'
import { listMessages, parseLogQuery, readRun } from './log'
import { parsePreferences, putPreferences, readPreferences } from './preferences'
import type { Secrets } from './secrets'
import { createSenders, type Answer, type SenderOrigins, type Senders } from './senders'
import { createSchedule, deleteSchedule, listSchedules } from './schedules'
import { SOCKET_PATH, RETRY_AFTER_SECONDS, createSockets, type SocketOptions, type Sockets } from './sockets'
import {
  cancelWorkflowRuns,
  createTrigger,
  parseCancelBody,
  parseTriggerBody,
  putUser,
  triggerStatus,
  MAX_IDEMPOTENCY_KEY,
} from './trigger'
import { verifyUserToken } from './user-token'
import {
  createWebhook,
  createWebhookSender,
  listWebhooks,
  parseWebhook,
  removeWebhook,
  testWebhook,
  type EventAnswer,
  type WebhookSender,
} from './webhooks'
import { headOf, listWorkflows, MAX_WORKFLOW_BYTES, putWorkflow, readWorkflow, setActive } from './workflows'

/**
 * Where the senders talk to: Apple's and Google's by default, a fake in the tests. `ca` is the PEM of an extra
 * certificate authority for a test server with a self-signed certificate; `apnsSandboxOrigin` falls back to `apnsOrigin`.
 */
export type NotifyOrigins = SenderOrigins

/** What the notification routes need beyond the bindings. Absent when notifications are off. */
export interface NotifyState {
  secrets: Secrets
  launches: LaunchMap
  origins: NotifyOrigins
  /** 60 registrations a minute per IP. */
  registerIpLimit: RateLimit
  /** 5 registrations a minute per install. */
  registerInstallLimit: RateLimit
  /** 30 tickets a minute per install: a client that reconnects with backoff stays far below it. */
  ticketLimit: RateLimit
  /** The inbox's tickets, sockets and frames. The engine and the routes publish through it. */
  sockets: Sockets
  log: (line: string) => void
  senders: Senders
  /** Provider answers, written by the engine's next slice. */
  answers: Answer[]
  /** Webhook events being sent, and the answers the engine's next slice writes. */
  webhooks: WebhookSender
  eventAnswers: EventAnswer[]
  /** The engine sets this when it starts, so a route or an answer can ask for a slice. */
  wake: () => void
  /** A test moves the senders' clock while it runs a slice at a time of its own. */
  clock: { override: number | null }
}

export function createNotifyState(options: {
  db: Database
  secrets: Secrets
  origins: NotifyOrigins
  log: (line: string) => void
  sockets?: SocketOptions
}): NotifyState {
  const { db, sockets, ...rest } = options
  const state: NotifyState = {
    ...rest,
    launches: createLaunchMap(),
    registerIpLimit: createRateLimit(60, 60),
    registerInstallLimit: createRateLimit(5, 60),
    ticketLimit: createRateLimit(30, 60),
    sockets: createSockets(db, sockets),
    answers: [],
    eventAnswers: [],
    webhooks: null as unknown as WebhookSender,
    wake: () => {},
    clock: { override: null },
    senders: null as unknown as Senders,
  }
  state.senders = createSenders({
    db,
    secrets: options.secrets,
    origins: options.origins,
    now: () => state.clock.override ?? Date.now(),
    log: options.log,
    onAnswer: (answer) => {
      state.answers.push(answer)
      state.wake()
    },
  })
  state.webhooks = createWebhookSender({
    fetch: options.origins.fetch,
    now: () => state.clock.override ?? Date.now(),
    onAnswer: (answer) => {
      state.eventAnswers.push(answer)
      state.wake()
    },
  })
  return state
}

type NotifyEnv = ConsoleEnv & DeviceEnv

/** What a backend or console handler gets. */
interface Call {
  db: Database
  state: NotifyState
  request: Request
  url: URL
  appId: string
  principal: Principal
  now: Date
  params: string[]
}

interface AppRoute {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** Matched against the path after `/apps/:appId`. */
  pattern: RegExp
  action: Action
  /** True for the one route that makes an app known, so it needs no release or credential yet. */
  makesAppKnown?: true
  handler: (call: Call) => Promise<Response> | Response
}

const ok = (body: unknown, status = 200): Response => json(body, status, { 'cache-control': 'no-store' })
const noContent = (): Response => new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
const decode = (text: string | undefined): string => {
  try {
    return decodeURIComponent(text ?? '')
  } catch {
    throw new NotifyHttpError('invalid_request', 'the path is not valid')
  }
}

/** A user or install id in a path: 1 to 255 characters, no control characters. */
function idOf(text: string | undefined, name: string): string {
  const id = decode(text)
  if (id === '' || id.length > 255 || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new NotifyHttpError('invalid_request', `the ${name} must be 1 to 255 characters`)
  }
  return id
}

/** After an erasure the installs it signed out or deleted lose their sockets; the answer is `204`. */
function erasedAnswer(c: Call, erased: Erased): Response {
  for (const installId of erased.installs) c.state.sockets.revalidate(c.appId, installId)
  return noContent()
}

const APP_ROUTES: AppRoute[] = [
  {
    method: 'GET',
    pattern: /^\/workflows$/,
    action: 'notify.read',
    handler: (c) => ok(listWorkflows(c.db, c.appId)),
  },
  {
    method: 'GET',
    pattern: /^\/workflows\/([^/]+)$/,
    action: 'notify.read',
    handler: (c) => {
      const workflow = readWorkflow(c.db, c.appId, decode(c.params[0]))
      if (!workflow) throw new NotifyHttpError('workflow', 'no such workflow')
      return ok(workflow)
    },
  },
  {
    method: 'PUT',
    pattern: /^\/workflows\/([^/]+)$/,
    action: 'notify.workflows',
    handler: async (c) => {
      const key = decode(c.params[0])
      if (!SLUG.test(key)) throw new NotifyHttpError('invalid_request', 'the workflow key is not valid')
      const body = await readJsonObject(c.request, MAX_WORKFLOW_BYTES + 1024)
      if (!('definition' in body)) throw new NotifyHttpError('invalid_request', 'definition is required')
      return ok(putWorkflow(c.db, c.appId, key, body.definition, actorOf(c.principal), c.now))
    },
  },
  {
    method: 'POST',
    pattern: /^\/workflows\/([^/]+)\/(activate|deactivate)$/,
    action: 'notify.workflows',
    handler: (c) => {
      setActive(c.db, c.appId, decode(c.params[0]), c.params[1] === 'activate', actorOf(c.principal), c.now)
      return noContent()
    },
  },
  {
    method: 'POST',
    pattern: /^\/workflows\/([^/]+)\/trigger$/,
    action: 'notify.send',
    handler: async (c) => {
      const key = decode(c.params[0])
      const head = SLUG.test(key) ? headOf(c.db, c.appId, key) : null
      if (!head) throw new NotifyHttpError('workflow', 'no such workflow')
      if (!head.active) throw new NotifyHttpError('workflow_inactive', 'this workflow is switched off')
      const idempotencyKey = c.request.headers.get('idempotency-key')
      if (
        idempotencyKey !== null &&
        (idempotencyKey === '' ||
          idempotencyKey.length > MAX_IDEMPOTENCY_KEY ||
          /[\u0000-\u001f\u007f]/.test(idempotencyKey))
      ) {
        throw new NotifyHttpError('invalid_request', `Idempotency-Key must be 1 to ${MAX_IDEMPOTENCY_KEY} characters`)
      }
      const raw = await readCapped(c.request, TRIGGER_BODY_BYTES, 'body')
      const body = parseJsonObject(raw)
      const { answer, replayed } = createTrigger(c.db, {
        appId: c.appId,
        key,
        version: head.version,
        body: parseTriggerBody(body),
        bodyHash: new Bun.CryptoHasher('sha256').update(raw).digest('hex'),
        idempotencyKey,
        actor: actorOf(c.principal),
        now: c.now,
      })
      if (!replayed) c.state.wake()
      return json(answer, 202, {
        'cache-control': 'no-store',
        ...(replayed ? { 'idempotent-replayed': 'true' } : {}),
      })
    },
  },
  {
    method: 'POST',
    pattern: /^\/workflows\/([^/]+)\/cancel$/,
    action: 'notify.send',
    handler: async (c) => {
      const key = decode(c.params[0])
      if (!SLUG.test(key) || !headOf(c.db, c.appId, key)) throw new NotifyHttpError('workflow', 'no such workflow')
      const body = parseCancelBody(await readJsonObject(c.request, TRIGGER_BODY_BYTES))
      return ok({ cancelled: cancelWorkflowRuns(c.db, c.appId, key, body, actorOf(c.principal), c.now) })
    },
  },
  {
    method: 'POST',
    pattern: /^\/schedules$/,
    action: 'notify.send',
    handler: async (c) => {
      const answer = createSchedule(
        c.db,
        c.appId,
        await readJsonObject(c.request, TRIGGER_BODY_BYTES),
        actorOf(c.principal),
        c.now,
      )
      c.state.wake()
      return ok(answer)
    },
  },
  { method: 'GET', pattern: /^\/schedules$/, action: 'notify.read', handler: (c) => ok(listSchedules(c.db, c.appId)) },
  {
    method: 'DELETE',
    pattern: /^\/schedules\/([^/]+)$/,
    action: 'notify.send',
    handler: (c) => {
      deleteSchedule(c.db, c.appId, decode(c.params[0]), actorOf(c.principal), c.now)
      return noContent()
    },
  },
  {
    method: 'GET',
    pattern: /^\/triggers\/([^/]+)$/,
    action: 'notify.read',
    handler: (c) => {
      const status = triggerStatus(c.db, c.appId, decode(c.params[0]))
      if (!status) throw new NotifyHttpError('trigger', 'no such trigger')
      return ok(status)
    },
  },
  {
    method: 'POST',
    pattern: /^\/audience\/count$/,
    action: 'notify.send',
    handler: async (c) => {
      const body = await readObject(c.request)
      return ok(countAudience(c.db, c.appId, parseAudience(body.audience)))
    },
  },
  {
    method: 'PUT',
    pattern: /^\/users\/([^/]+)$/,
    action: 'notify.users',
    handler: async (c) => {
      const userId = decode(c.params[0])
      if (userId === '' || userId.length > 255 || /[\u0000-\u001f\u007f]/.test(userId)) {
        throw new NotifyHttpError('invalid_request', 'the user id must be 1 to 255 characters')
      }
      return ok({ user: putUser(c.db, c.appId, userId, await readObject(c.request), c.now) })
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/users\/([^/]+)$/,
    action: 'notify.users',
    handler: (c) => {
      const erased = eraseUser(c.db, c.appId, idOf(c.params[0], 'user id'), actorOf(c.principal), c.now)
      return erasedAnswer(c, erased)
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/installs\/([^/]+)$/,
    action: 'notify.users',
    handler: (c) => {
      const erased = eraseInstall(c.db, c.appId, idOf(c.params[0], 'install id'), actorOf(c.principal), c.now)
      return erasedAnswer(c, erased)
    },
  },
  {
    method: 'GET',
    pattern: /^\/messages$/,
    action: 'notify.read',
    handler: (c) => ok(listMessages(c.db, c.appId, parseLogQuery(c.url.searchParams))),
  },
  {
    method: 'GET',
    pattern: /^\/runs\/([^/]+)$/,
    action: 'notify.read',
    handler: (c) => {
      const run = readRun(c.db, c.appId, decode(c.params[0]))
      if (!run) throw new NotifyHttpError('run', 'no such run')
      return ok(run)
    },
  },
  { method: 'GET', pattern: /^\/webhooks$/, action: 'notify.admin', handler: (c) => ok(listWebhooks(c.db, c.appId)) },
  {
    method: 'POST',
    pattern: /^\/webhooks$/,
    action: 'notify.admin',
    handler: async (c) => {
      const request = parseWebhook(await readObject(c.request))
      return ok(createWebhook(c.db, c.appId, request, actorOf(c.principal), c.now))
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/webhooks\/([^/]+)$/,
    action: 'notify.admin',
    handler: (c) => {
      removeWebhook(c.db, c.appId, decode(c.params[0]), actorOf(c.principal), c.now)
      return noContent()
    },
  },
  {
    method: 'POST',
    pattern: /^\/webhooks\/([^/]+)\/test$/,
    action: 'notify.admin',
    handler: async (c) => ok(await testWebhook(c.db, c.state.origins.fetch, c.appId, decode(c.params[0]), c.now)),
  },
  {
    method: 'GET',
    pattern: /^\/credentials$/,
    action: 'notify.admin',
    handler: async (c) =>
      ok(
        await listCredentials(c.db, c.state.secrets, c.appId, (provider, environment) =>
          c.state.senders.breakerOf(c.appId, provider, environment),
        ),
      ),
  },
  {
    method: 'PUT',
    pattern: /^\/credentials\/apns$/,
    action: 'notify.admin',
    makesAppKnown: true,
    handler: async (c) => ok(await putApns(deps(c), c.appId, await readObject(c.request))),
  },
  {
    method: 'PUT',
    pattern: /^\/credentials\/fcm$/,
    action: 'notify.admin',
    makesAppKnown: true,
    handler: async (c) => ok(await putFcm(deps(c), c.appId, await readObject(c.request))),
  },
  {
    method: 'DELETE',
    pattern: /^\/credentials\/([^/]+)$/,
    action: 'notify.admin',
    handler: (c) => {
      removeCredential(
        c.db,
        c.appId,
        decode(c.params[0]),
        actorOf(c.principal),
        c.now,
        c.state.senders.credentialChanged,
      )
      return noContent()
    },
  },
  { method: 'GET', pattern: /^\/keys$/, action: 'notify.admin', handler: (c) => ok(listKeys(c.db, c.appId)) },
  {
    method: 'POST',
    pattern: /^\/keys$/,
    action: 'notify.admin',
    handler: async (c) => {
      const body = await readObject(c.request)
      return ok(await addKey(c.db, c.appId, body.publicKeyPem, actorOf(c.principal), c.now))
    },
  },
  {
    method: 'POST',
    pattern: /^\/keys\/([^/]+)\/retire$/,
    action: 'notify.admin',
    handler: (c) => {
      retireKey(c.db, c.appId, decode(c.params[0]), actorOf(c.principal), c.now)
      return noContent()
    },
  },
  {
    method: 'GET',
    pattern: /^\/installs$/,
    action: 'notify.read',
    handler: (c) =>
      ok(
        listInstalls(c.db, c.appId, {
          user: c.url.searchParams.get('user'),
          install: c.url.searchParams.get('install'),
          cursor: c.url.searchParams.get('cursor'),
        }),
      ),
  },
  {
    method: 'POST',
    pattern: /^\/test$/,
    action: 'notify.send',
    handler: async (c) => {
      const body = await readObject(c.request)
      const installId = body.installId
      if (typeof installId !== 'string' || installId === '' || installId.length > 64) {
        throw new NotifyHttpError('invalid_request', 'installId is required')
      }
      const title = optionalText(body, 'title', TEST_TITLE, 200)
      const text = optionalText(body, 'body', TEST_BODY, 2000)
      const messageId = enqueueTestPush(c.db, {
        appId: c.appId,
        installId,
        title,
        body: text,
        actor: actorOf(c.principal),
        now: c.now,
      })
      if (messageId === null) throw new NotifyHttpError('install', 'no such install')
      c.state.wake()
      return ok({ messageId })
    },
  },
  {
    method: 'GET',
    pattern: /^\/messages\/([^/]+)$/,
    action: 'notify.read',
    handler: (c) => {
      const message = readMessage(c.db, c.appId, decode(c.params[0]))
      if (!message) throw new NotifyHttpError('message', 'no such message')
      return ok(message)
    },
  },
]

/** The largest trigger body: 1,000 recipients and 32 KB of data fit well inside it. */
const TRIGGER_BODY_BYTES = 512 * 1024

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new NotifyHttpError('invalid_request', 'body is not valid JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new NotifyHttpError('invalid_request', 'body must be an object')
  }
  return value as Record<string, unknown>
}

async function readJsonObject(request: Request, max: number): Promise<Record<string, unknown>> {
  return parseJsonObject(await readCapped(request, max, 'body'))
}

const TEST_TITLE = 'Torq test'
const TEST_BODY = 'This push came from torq notify test.'

/** A text field of at most `max` characters, or the fallback when it is absent. */
function optionalText(body: Record<string, unknown>, name: string, fallback: string, max: number): string {
  const value = body[name]
  if (value === undefined) return fallback
  if (typeof value !== 'string' || value === '' || value.length > max) {
    throw new NotifyHttpError('invalid_request', `${name} must be text of 1 to ${max} characters`)
  }
  return value
}

/** One message with its deliveries, for `torq notify test` to show what became of the push. */
function readMessage(db: Database, appId: string, id: string): NotifyMessageResponse | null {
  const message = db
    .query('SELECT id, status, reason, title, body, created_at FROM notify_messages WHERE id = ? AND app_id = ?')
    .get(id, appId) as {
    id: string
    status: string
    reason: string | null
    title: string | null
    body: string | null
    created_at: string
  } | null
  if (!message) return null
  const deliveries = db
    .query(
      `SELECT install_id, provider, status, reason, attempts, sent_at FROM notify_deliveries WHERE message_id = ? ORDER BY install_id`,
    )
    .all(id) as {
    install_id: string
    provider: 'apns' | 'fcm'
    status: string
    reason: string | null
    attempts: number
    sent_at: string | null
  }[]
  return {
    id: message.id,
    status: message.status,
    reason: message.reason,
    title: message.title,
    body: message.body,
    createdAt: message.created_at,
    deliveries: deliveries.map((delivery) => ({
      installId: delivery.install_id,
      provider: delivery.provider,
      status: delivery.status,
      reason: delivery.reason,
      attempts: delivery.attempts,
      sentAt: delivery.sent_at,
    })),
  }
}

const deps = (c: Call) => ({
  db: c.db,
  secrets: c.state.secrets,
  now: c.now,
  actor: actorOf(c.principal),
  changed: c.state.senders.credentialChanged,
})

/** An app is known once it has a release, a `project_settings` row or a notification credential. */
function appKnown(db: Database, appId: string): boolean {
  const row = db
    .query(
      `SELECT EXISTS (SELECT 1 FROM releases WHERE app_id = ?1) OR EXISTS (SELECT 1 FROM project_settings WHERE app_id = ?1)
         OR EXISTS (SELECT 1 FROM notify_credentials WHERE app_id = ?1) AS known`,
    )
    .get(appId) as { known: number }
  return row.known === 1
}

const tooMany = () => notifyError('rate_limited', 'too many requests; wait a minute and try again')

/** Reads a device route's JSON body. A device sends little: 16 KB is far above a registration. */
async function deviceBody(request: Request): Promise<unknown> {
  const bytes = await readCapped(request, 16 * 1024, 'body')
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new NotifyHttpError('invalid_request', 'body is not valid JSON')
  }
}

async function handleDevice(
  request: Request,
  path: string,
  db: Database,
  state: NotifyState,
  now: Date,
): Promise<Response> {
  const secret = request.headers.get(SECRET_HEADER)
  if (path === '/v1/notify/installs') {
    if (request.method !== 'POST') return notifyError('method_not_allowed', 'method not allowed for this path')
    if (!(await state.registerIpLimit.limit({ key: limitKey(clientIp(request)) })).success) return tooMany()
    const registration = parseRegistration(await deviceBody(request))
    if (!(await state.registerInstallLimit.limit({ key: registration.installId })).success) return tooMany()
    if (!appKnown(db, registration.appId)) throw new NotifyHttpError('app', 'no such app')
    return ok(await registerInstall(db, registration, secret, now))
  }
  if (path === '/v1/notify/identify') {
    if (request.method === 'POST') {
      const ids = readInstallIds(await deviceBody(request))
      const header = request.headers.get('authorization') ?? ''
      if (!header.startsWith('Bearer ') || header.length === 'Bearer '.length) {
        throw new NotifyHttpError('user_token_invalid', 'send the user token as Authorization: Bearer <token>')
      }
      await identify(db, ids, secret, header.slice('Bearer '.length), now)
      // The install may now belong to another user: sockets opened for the first one end.
      state.sockets.revalidate(ids.appId, ids.installId)
      return noContent()
    }
    if (request.method === 'DELETE') {
      const ids = readInstallIds(await deviceBody(request))
      await signOut(db, ids, secret, now)
      state.sockets.revalidate(ids.appId, ids.installId)
      return noContent()
    }
    return notifyError('method_not_allowed', 'method not allowed for this path')
  }
  if (path === '/v1/notify/opened') {
    if (request.method !== 'POST') return notifyError('method_not_allowed', 'method not allowed for this path')
    const body = (await deviceBody(request)) as Record<string, unknown>
    const ids = readInstallIds(body)
    const messageId = body.messageId
    if (typeof messageId !== 'string' || messageId === '' || messageId.length > 64) {
      throw new NotifyHttpError('invalid_request', 'messageId is required')
    }
    const { userId } = await verifyInstall(db, ids.appId, ids.installId, secret, now)
    markOpened(db, ids, userId, messageId, now)
    return noContent()
  }
  if (path === '/v1/notify/preferences') {
    if (request.method === 'GET') {
      const ids = readInstallIds(Object.fromEntries(new URL(request.url).searchParams))
      const recipient = await recipientOf(db, ids, secret, request, now)
      return ok({ preferences: readPreferences(db, ids.appId, recipient) })
    }
    if (request.method === 'PUT') {
      const body = (await deviceBody(request)) as Record<string, unknown>
      const ids = readInstallIds(body)
      const recipient = await recipientOf(db, ids, secret, request, now)
      return ok({ preferences: putPreferences(db, ids.appId, recipient, parsePreferences(body.preferences), now) })
    }
    return notifyError('method_not_allowed', 'method not allowed for this path')
  }
  if (path === '/v1/notify/inbox') {
    if (request.method !== 'GET') return notifyError('method_not_allowed', 'method not allowed for this path')
    const params = new URL(request.url).searchParams
    const ids = readInstallIds(Object.fromEntries(params))
    const query = parseInboxQuery(params)
    const recipient = await recipientOf(db, ids, secret, request, now)
    return ok(listInbox(db, ids.appId, recipient, query))
  }
  if (path === '/v1/notify/inbox/status') {
    if (request.method !== 'POST') return notifyError('method_not_allowed', 'method not allowed for this path')
    const body = (await deviceBody(request)) as Record<string, unknown>
    const ids = readInstallIds(body)
    const change = parseStatusChange(body)
    const recipient = await recipientOf(db, ids, secret, request, now)
    const { changed, unread } = changeStatus(db, ids.appId, recipient, change, now)
    // The recipient's other open apps follow: a read on one phone clears the badge on the other.
    if (changed.length > 0) {
      state.sockets.publish(ids.appId, recipient, {
        type: 'status',
        ids: change.ids === null ? null : changed,
        set: change.set,
        unread,
      })
    }
    return ok({ unread })
  }
  if (path === '/v1/notify/inbox/ticket') {
    if (request.method !== 'POST') return notifyError('method_not_allowed', 'method not allowed for this path')
    const ids = readInstallIds(await deviceBody(request))
    const recipient = await recipientOf(db, ids, secret, request, now)
    if (!(await state.ticketLimit.limit({ key: ids.installId })).success) {
      throw new NotifyHttpError(
        'rate_limited',
        'too many tickets; wait a minute',
        {},
        { 'retry-after': String(RETRY_AFTER_SECONDS) },
      )
    }
    return ok(state.sockets.issueTicket(ids, recipient))
  }
  // The upgrade is answered in `bun.ts`'s fetch handler, before a request is rebuilt; a plain request lands here.
  if (path === SOCKET_PATH) return notifyError('invalid_request', 'this route opens a WebSocket')
  return notifyError('not_found', 'no such route')
}

/**
 * Whose preferences a device call reads or writes: the user's when the install is signed in, which needs that user's
 * token, and the install's own otherwise.
 */
async function recipientOf(
  db: Database,
  ids: { appId: string; installId: string },
  secret: string | null,
  request: Request,
  now: Date,
): Promise<string> {
  const { userId } = await verifyInstall(db, ids.appId, ids.installId, secret, now)
  if (userId === null) return `i:${ids.installId}`
  const header = request.headers.get('authorization') ?? ''
  if (!header.startsWith('Bearer ') || header.length === 'Bearer '.length) {
    throw new NotifyHttpError('user_token_invalid', 'send the user token as Authorization: Bearer <token>')
  }
  const subject = await verifyUserToken(db, ids.appId, header.slice('Bearer '.length), now)
  // A token for another user is no proof for this install's user.
  if (subject !== userId) throw new NotifyHttpError('user_token_invalid', 'the user token is for another user')
  return `u:${userId}`
}

/**
 * `POST /v1/notify/opened`: a tap on a push. The message must be one of this install's: addressed to it, or to the user
 * it is signed in as. `interacted_at` is set once, so a second tap changes nothing. Another recipient's message
 * answers the same `404 message` as one that does not exist.
 */
function markOpened(
  db: Database,
  ids: { appId: string; installId: string },
  userId: string | null,
  messageId: string,
  now: Date,
): void {
  const recipients = [`i:${ids.installId}`, ...(userId === null ? [] : [`u:${userId}`])]
  const message = db
    .query(
      `SELECT id, run_id, workflow_key, channel, recipient, status FROM notify_messages
       WHERE id = ? AND app_id = ? AND recipient IN (SELECT value FROM json_each(?))`,
    )
    .get(messageId, ids.appId, JSON.stringify(recipients)) as {
    id: string
    run_id: string | null
    workflow_key: string | null
    channel: string
    recipient: string
    status: string
  } | null
  if (!message) throw new NotifyHttpError('message', 'no such message')
  const at = now.toISOString()
  db.transaction(() => {
    const first = db
      .query('UPDATE notify_messages SET interacted_at = ?2, updated_at = ?2 WHERE id = ?1 AND interacted_at IS NULL')
      .run(messageId, at)
    // A second tap changes nothing, so it reports nothing.
    if (first.changes === 0) return
    recordEvent(
      db,
      'message.interacted',
      ids.appId,
      () => ({
        kind: 'message',
        id: message.id,
        runId: message.run_id,
        workflow: message.workflow_key,
        channel: message.channel,
        recipient: message.recipient,
        status: message.status,
        reason: null,
      }),
      at,
    )
  })()
}

const APP_PATH = /^\/v1\/notify\/apps\/([^/]+)(\/.*)?$/

async function handleApp(
  request: Request,
  env: NotifyEnv,
  db: Database,
  state: NotifyState,
  url: URL,
  path: string,
  dash: boolean,
  now: Date,
): Promise<Response> {
  const match = APP_PATH.exec(path)
  const appId = decode(match?.[1])
  const rest = match?.[2] ?? ''
  const candidates = APP_ROUTES.map((route) => ({ route, found: route.pattern.exec(rest) })).filter((c) => c.found)
  if (!match || !SLUG.test(appId) || candidates.length === 0) return notifyError('not_found', 'no such route')
  const chosen = candidates.find((c) => c.route.method === request.method)
  if (!chosen?.found) return notifyError('method_not_allowed', 'method not allowed for this path')
  const { route, found } = chosen

  // A cookie request that changes something is a browser's: it proves it first. A bearer request carries no cookie.
  if (dash && request.method !== 'GET' && !request.headers.has('authorization')) requireBrowserRules(request)
  // The backend paths take a token only: a cookie there would be a browser's request on a route made for servers.
  if (!dash && !request.headers.has('authorization')) throw new HttpError('unauthorized', 'send a valid token')
  const authenticated = await authenticate(env, request)
  if (!authenticated) throw new HttpError('unauthorized', 'sign in, or send a valid token')
  if (!can(route.action, authenticated.principal)) throw new HttpError('forbidden', 'your role can not do this')
  if (!route.makesAppKnown && !appKnown(db, appId)) throw new NotifyHttpError('app', 'no such app')
  const response = await route.handler({
    db,
    state,
    request,
    url,
    appId,
    principal: authenticated.principal,
    now,
    params: found.slice(1),
  })
  return withCookies(response, authenticated.cookies)
}

/**
 * Handles one request under `/v1/notify/` or `/v1/dash/notify/`. `state` is null when the server runs without a valid
 * `TORQ_SECRETS_KEY`: every route then answers `503 notifications_off`.
 */
export async function handleNotify(
  request: Request,
  env: NotifyEnv,
  db: Database,
  state: NotifyState | null,
): Promise<Response> {
  const url = new URL(request.url)
  const dash = url.pathname.startsWith('/v1/dash/notify/')
  // The console's paths are the backend's under `/v1/dash`, so one table serves both.
  const path = dash ? `/v1${url.pathname.slice('/v1/dash'.length)}` : url.pathname
  const finish = (response: Response) => (dash ? withSecurityHeaders(response) : response)
  try {
    if (!state) return finish(notifyError('notifications_off', 'this server runs without notifications'))
    const now = requestNow(env, request)
    const response = path.startsWith('/v1/notify/apps/')
      ? await handleApp(request, env, db, state, url, path, dash, now)
      : dash
        ? notifyError('not_found', 'no such route')
        : await handleDevice(request, path, db, state, now)
    return finish(response)
  } catch (error) {
    if (error instanceof NotifyHttpError) {
      return finish(notifyError(error.code, error.message, error.headers, error.extra))
    }
    if (error instanceof HttpError) return finish(errorResponse(error.code, error.message))
    if (error instanceof ValidationError) return finish(notifyError('invalid_request', error.message))
    // Only the error's name is logged: a message can carry what a request held.
    state?.log(`notifications: ${request.method} ${path} failed (${error instanceof Error ? error.name : 'error'})`)
    return finish(notifyError('internal', 'internal error'))
  }
}
