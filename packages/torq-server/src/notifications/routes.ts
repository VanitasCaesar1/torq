// The notification routes (notifications.md, section 9), served by the Docker entry only: `src/bun.ts` matches
// `/v1/notify/` and `/v1/dash/notify/` before the device and console handlers, and nothing in the Workers imports this
// folder, so `worker.js` and `console.js` do not grow (`scripts/size-check.ts` proves it).
//
// Three kinds of route share this file:
//   device routes   `/v1/notify/installs`, `/v1/notify/identify`: the install secret and, to identify, a user token
//   backend routes  `/v1/notify/apps/:appId/…`: a bearer token (service, personal or admin), never a cookie
//   console routes  `/v1/dash/notify/apps/:appId/…`: the same handlers, through `handleDash`'s checks in its order
import type { Database } from 'bun:sqlite'
import { ValidationError, SLUG } from 'torq-protocol'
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
import { listCredentials, putApns, putFcm, removeCredential } from './credentials'
import { NotifyHttpError, notifyError } from './errors'
import {
  SECRET_HEADER,
  createLaunchMap,
  identify,
  listInstalls,
  parseRegistration,
  readInstallIds,
  registerInstall,
  signOut,
  type LaunchMap,
} from './installs'
import { addKey, listKeys, retireKey } from './keys'
import type { Secrets } from './secrets'

/** Where the senders talk to (PR 4). Tests point them at fakes; production uses Apple's and Google's. */
export interface NotifyOrigins {
  apnsOrigin: string
  fcmOrigin: string
  oauthUrl: string
  /** PEM of an extra certificate authority, for a test server with a self-signed certificate. */
  ca?: string
  fetch: typeof fetch
}

/** What the notification routes need beyond the bindings. Absent when notifications are off. */
export interface NotifyState {
  secrets: Secrets
  launches: LaunchMap
  origins: NotifyOrigins
  /** 60 registrations a minute per IP. */
  registerIpLimit: RateLimit
  /** 5 registrations a minute per install. */
  registerInstallLimit: RateLimit
  log: (line: string) => void
}

export function createNotifyState(options: {
  secrets: Secrets
  origins: NotifyOrigins
  log: (line: string) => void
}): NotifyState {
  return {
    ...options,
    launches: createLaunchMap(),
    registerIpLimit: createRateLimit(60, 60),
    registerInstallLimit: createRateLimit(5, 60),
  }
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

const APP_ROUTES: AppRoute[] = [
  {
    method: 'GET',
    pattern: /^\/credentials$/,
    action: 'notify.admin',
    handler: async (c) => ok(await listCredentials(c.db, c.state.secrets, c.appId)),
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
      removeCredential(c.db, c.appId, decode(c.params[0]), actorOf(c.principal), c.now)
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
]

const deps = (c: Call) => ({ db: c.db, secrets: c.state.secrets, now: c.now, actor: actorOf(c.principal) })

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
      return noContent()
    }
    if (request.method === 'DELETE') {
      await signOut(db, readInstallIds(await deviceBody(request)), secret, now)
      return noContent()
    }
    return notifyError('method_not_allowed', 'method not allowed for this path')
  }
  // The inbox, preferences and taps arrive with later pull requests.
  return notifyError('not_found', 'no such route')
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
    if (error instanceof NotifyHttpError) return finish(notifyError(error.code, error.message))
    if (error instanceof HttpError) return finish(errorResponse(error.code, error.message))
    if (error instanceof ValidationError) return finish(notifyError('invalid_request', error.message))
    // Only the error's name is logged: a message can carry what a request held.
    state?.log(`notifications: ${request.method} ${path} failed (${error instanceof Error ? error.name : 'error'})`)
    return finish(notifyError('internal', 'internal error'))
  }
}
