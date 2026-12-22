// The gate's routes (docs/designs/sim-host.md, "Every request" and "The gate's API"). The checks run in the order the
// design gives: `Host`, `Origin`, who it is, then whether they may.
import type { Database } from 'bun:sqlite'
import { availableParallelism, totalmem } from 'node:os'
import type { Server } from 'bun'
import { SHOT_NAMES } from '../../report/data'
import {
  LIMITS,
  parseEnter,
  parseLinkOrder,
  parseStartOrder,
  PROTOCOL,
  ProtocolError,
  type ErrorBody,
  type HostInfo,
  type Link,
} from '../protocol'
import type { openAgentRoutes } from './agent'
import { AGENT_BODY_BYTES, agentRefusal, readLimited } from './agent-commands'
import {
  hostAllowed,
  isSecure,
  notFound,
  originAllowed,
  Refusal,
  stillGood,
  tokenById,
  tokenOf,
  type Caller,
  type Token,
} from './auth'
import type { Evidence } from './evidence'
import type { Files } from './files'
import type { Links } from './links'
import type { Live, LiveData } from './live'
import type { Page } from './page'
import type { Sessions } from './sessions'

export interface Routes {
  db: Database
  files: Files
  evidence: Evidence
  sessions: Sessions
  links: Links
  live: Live
  page: Page | null
  now: () => number
  random: (bytes: number) => Uint8Array
  name: string
  origin: string | null
  version: string
  emulator: string
  freeBytes: () => number
  /** The routes of agent-device. */
  agents: ReturnType<typeof openAgentRoutes>
  log: (line: string) => void
}

/** A body that is not a file, read no further than its limit. */
async function readJson(request: Request, limit: number): Promise<unknown> {
  const tooLarge = new Refusal(413, 'too_large', 'The body is too large')
  // One that says it is too large is not waited for.
  if (Number(request.headers.get('content-length')) > limit) throw tooLarge
  const parts: Uint8Array[] = []
  let length = 0
  for await (const part of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    length += part.byteLength
    if (length > limit) throw tooLarge
    parts.push(part)
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'))
  } catch {
    throw new Refusal(400, 'bad_request', 'The body is not JSON')
  }
}

/** The body, as `parse` takes it. */
async function readBody<T>(
  request: Request,
  parse: (value: unknown) => T,
  limit: number = LIMITS.jsonBytes,
): Promise<T> {
  const body = await readJson(request, limit)
  try {
    return parse(body)
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error
    throw new Refusal(400, 'bad_request', error.message)
  }
}

const SESSION_ROUTE =
  /^\/v1\/sessions\/([0-9a-z]{4})(?:\/(live|files|picture|report|links|shots|agent)(?:\/([A-Za-z0-9./-]{1,100}))?)?$/
const AGENT_DEVICE_ROUTE = /^\/v1\/sessions\/([0-9a-z]{4})\/agent-device\/(.{1,500})$/
/** How long a report's address works. */
const REPORT_MS = 3600_000
/**
 * Bodies of one token that are read at once. Each is in memory until it has ended. agent-device sends four. A `session`
 * token's count as those of the token that asked for it, or each new one would bring its own. Uploads are counted apart,
 * to the same number: a file goes to disk as it comes, but what has arrived and is not written yet is in memory. `torq`
 * sends one file at a time.
 */
const BODIES = 8

const cookieName = (session: string, secure: boolean): string =>
  secure ? `__Host-torq-sim-${session}` : `torq-sim-${session}`

function cookieOf(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const at = part.indexOf('=')
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim()
  }
  return null
}

export function handler(routes: Routes): (request: Request, server: Server<LiveData>) => Promise<Response | undefined> {
  const { db, files, evidence, sessions, links, live, agents, origin, now } = routes
  /** The reports that have an address now, by the secret in it. */
  const reports = new Map<string, { session: string; token: number; until: number }>()
  /** The bodies being read now, by token. */
  const bodies = new Map<number, number>()
  const uploads = new Map<number, number>()

  /** Reads a body of this token's, unless too many are on the way: then it is not started, and the answer is null. */
  async function counted<T>(token: number, read: () => Promise<T>, of = bodies): Promise<{ body: T } | null> {
    const before = of.get(token) ?? 0
    if (before >= BODIES) return null
    of.set(token, before + 1)
    try {
      return { body: await read() }
    } finally {
      const left = (of.get(token) as number) - 1
      if (left === 0) of.delete(token)
      else of.set(token, left)
    }
  }

  const tooMany = () => new Refusal(429, 'too_many', 'Too many requests at once. Try again in a few seconds.')

  async function tokenBody<T>(token: number, request: Request, parse: (value: unknown) => T): Promise<T> {
    const read = await counted(token, () => readBody(request, parse))
    if (read === null) throw tooMany()
    return read.body
  }

  /** What only a token may ask. */
  async function forToken(token: Token, request: Request, pathname: string): Promise<Response> {
    const { method } = request
    if (method === 'GET' && pathname === '/v1/host')
      return Response.json({
        protocol: PROTOCOL,
        version: routes.version,
        name: routes.name,
        origin,
        slots: sessions.slots(),
        cpus: availableParallelism(),
        memoryBytes: totalmem(),
        diskFreeBytes: routes.freeBytes(),
        emulator: routes.emulator,
        // A `session` token never comes this far.
        tokenKind: token.kind as 'person' | 'agent',
      } satisfies HostInfo)

    const file = /^\/v1\/files\/([0-9a-f]{64})$/.exec(pathname)?.[1]
    if (file !== undefined && method === 'PUT') {
      const stored = await counted(token.id, () => files.store(token.id, file, request.body), uploads)
      if (stored === null) throw tooMany()
      return new Response(null, { status: 204 })
    }
    if (file !== undefined && method === 'HEAD') {
      if (files.size(token.id, file) === null) return new Response(null, { status: 404 })
      files.touch(token.id, file)
      return new Response(null, { status: 204 })
    }
    if (pathname === '/v1/sessions' && method === 'GET') return Response.json(sessions.list(token))
    if (pathname === '/v1/sessions' && method === 'POST')
      return Response.json(sessions.claim(token, await tokenBody(token.id, request, parseStartOrder)), { status: 201 })
    throw notFound()
  }

  /** `POST /v1/enter`: a link's secret for a view's cookie. */
  async function enter(request: Request, secure: boolean): Promise<Response> {
    const order = await readBody(request, parseEnter, LIMITS.enterBytes)
    const { session: id } = order
    const name = cookieName(id, secure)
    // A person who opens a link that watches stays a person: they are trying the link they made.
    const before = links.find(id, cookieOf(request, name))
    if (before?.opens === true && order.secret.startsWith('w.'))
      return Response.json(sessions.get({ kind: 'view', view: before }, id))
    const { view, cookie } = links.enter(order)
    const seconds = Math.floor((view.expiresAt - now()) / 1000)
    return Response.json(sessions.get({ kind: 'view', view }, id), {
      headers: {
        'set-cookie': `${name}=${cookie}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`,
      },
    })
  }

  /** What a token or a view may ask about one session. The caller may see the session: that was looked at. */
  async function forSession(
    request: Request,
    caller: Caller,
    id: string,
    rest: string,
    name: string | undefined,
    base: string,
  ): Promise<Response> {
    const { method } = request
    const opens = caller.kind === 'token' || caller.view.opens
    const token = caller.kind === 'token' ? caller.token.id : caller.view.token
    const no = new Refusal(403, 'not_allowed', 'This link does not allow this')
    if (rest === 'files' && method === 'GET') {
      if (caller.kind === 'view') throw no
      if (name === undefined) return Response.json(evidence.list(id))
      return evidence.serve(id, name, request.headers.get('range'))
    }
    if (rest === 'shots' && method === 'GET') {
      if (name === undefined || !SHOT_NAMES.includes(name)) throw notFound()
      return evidence.serve(id, `check/shots/${name}.png`, null)
    }
    if (name !== undefined) throw notFound()
    if (rest === 'agent' && method === 'POST') {
      // A page never gets a token.
      if (caller.kind === 'view') throw no
      return agents.access(caller.token, sessions.get(caller, id), base)
    }
    if (rest === 'picture' && method === 'GET') return sessions.picture(id)
    if (rest === 'report' && method === 'POST') {
      if (!opens) throw no
      if (sessions.get(caller, id).state !== 'ended')
        throw new Refusal(409, 'not_ended', 'The report is there when the session has ended')
      if (!evidence.list(id).some((file) => file.name === 'session/report.html'))
        throw new Refusal(404, 'not_found', 'This session has no report')
      for (const [secret, { until }] of reports) if (until <= now()) reports.delete(secret)
      const secret = Buffer.from(routes.random(32)).toString('base64url')
      reports.set(secret, { session: id, token, until: now() + REPORT_MS })
      return Response.json({ url: `${base}/e/${secret}/session/report.html` })
    }
    if (rest === 'links' && method === 'POST') {
      if (!opens) throw no
      const order = await tokenBody(token, request, parseLinkOrder)
      if (order.kind === 'p' && (caller.kind === 'view' || caller.token.kind !== 'person')) throw no
      if (sessions.get(caller, id).state === 'ended') throw new Refusal(409, 'ended', 'The session has ended')
      const { secret, expiresAt } = links.make(id, order, token)
      return Response.json({
        url: `${base}/s/${id}#${secret}`,
        expiresAt: new Date(expiresAt).toISOString(),
      } satisfies Link)
    }
    if (rest === 'links' && method === 'DELETE') {
      if (!opens) throw no
      links.revoke(id)
      return new Response(null, { status: 204 })
    }
    throw notFound()
  }

  async function route(request: Request, server: Server<LiveData>): Promise<Response | undefined> {
    const host = request.headers.get('host')
    if (!hostAllowed(host, origin)) throw new Refusal(421, 'wrong_host', 'This gate is not known by that name')
    const from = request.headers.get('origin')
    const wrongOrigin = new Refusal(403, 'wrong_origin', 'The request comes from another page')
    if (!originAllowed(from, host as string, origin)) throw wrongOrigin

    const { method } = request
    const { pathname, searchParams } = new URL(request.url)
    const secure = isSecure(host as string, origin)
    if (method === 'GET' && pathname === '/v1/health')
      return Response.json({ protocol: PROTOCOL, version: routes.version })
    if (method === 'POST' && pathname === '/v1/enter') return enter(request, secure)
    if (method === 'GET') {
      const file = routes.page?.serve(pathname, request) ?? null
      if (file !== null) return file
    }
    const page = /^\/e\/([A-Za-z0-9_-]{43})\/([A-Za-z0-9./-]{1,100})$/.exec(pathname)
    if (method === 'GET' && page !== null) {
      const report = reports.get(page[1] as string)
      // It ends with the token that asked for it, as links and views do.
      if (report === undefined || report.until <= now() || !stillGood(tokenById(db, report.token), now()))
        throw notFound()
      return evidence.page(report.session, page[2] as string, request.headers.get('range'))
    }

    const authorization = request.headers.get('authorization')
    const [, agentSession, agentPath] = AGENT_DEVICE_ROUTE.exec(pathname) ?? []
    if (agentSession !== undefined) {
      /** A token in a header, and nothing else: no cookie, and no token in a body. */
      const allowed = () => {
        const token = tokenOf(db, authorization, now())
        if (token === null)
          throw new Refusal(401, 'not_signed_in', 'This needs a token that is known and has not ended')
        // A `session` token was made for one session. To it no other exists.
        if (token.kind === 'session' && token.session !== agentSession) throw notFound()
        const caller: Caller =
          token.kind === 'session'
            ? // It was made for this session, which whoever asked for it could see.
              { kind: 'token', token: { ...token, kind: 'person' } }
            : { kind: 'token', token }
        return { token: token.id, payer: token.parent ?? token.id, session: sessions.get(caller, agentSession) }
      }
      const { payer } = allowed()
      const read =
        method !== 'POST'
          ? { body: new Uint8Array() }
          : // One that says it is too large is not waited for.
            Number(request.headers.get('content-length')) > AGENT_BODY_BYTES
            ? { body: null }
            : await counted(payer, () => readLimited(request.body, AGENT_BODY_BYTES))
      if (read === null) return agentRefusal('busy', null)
      // Commands can be long and quiet. Only now: a body that is held back keeps the server's limit.
      server.timeout(request, 0)
      // Asked again: the token or the session may have ended while the body came.
      const { token, session } = allowed()
      return agents.route(request, token, session, agentPath as string, read.body)
    }
    const token = tokenOf(db, authorization, now())
    const [, id, rest, name] = SESSION_ROUTE.exec(pathname) ?? []
    let caller: Caller | null = token === null ? null : { kind: 'token', token }
    // A token that is not good is not replaced by a cookie.
    if (authorization === null && id !== undefined) {
      const view = links.find(id, cookieOf(request, cookieName(id, secure)))
      if (view !== null) caller = { kind: 'view', view }
    }
    const isLive = rest === 'live' && name === undefined && method === 'GET'
    // Browsers send a cookie for whatever page asks, so a request that does something has to say which page it was.
    if (caller?.kind !== 'token' && (isLive || method !== 'GET') && from === null && caller !== null) throw wrongOrigin
    if (isLive && authorization === null && from !== null) {
      // The page can't read why a WebSocket was refused, so it is taken and closed with a code.
      const version = searchParams.get('v')
      const old = version !== null && version !== String(PROTOCOL)
      const gone = caller === null && links.gone(id as string, cookieOf(request, cookieName(id as string, secure)))
      // A browser that can't decode the video asks for none, and shows still pictures.
      const pictures = searchParams.get('pictures') !== '0'
      if (server.upgrade(request, { data: live.data(id as string, caller, { pictures, old, gone }) })) return undefined
      throw new Refusal(400, 'bad_request', 'This route is a WebSocket')
    }
    if (caller === null) throw new Refusal(401, 'not_signed_in', 'This needs a token that is known and has not ended')
    // A session token is for agent-device's routes only, which were looked at above.
    if (caller.kind === 'token' && caller.token.kind === 'session')
      throw new Refusal(403, 'not_allowed', 'This token is not for this')
    if (id === undefined) {
      if (caller.kind === 'view') throw notFound()
      return forToken(caller.token, request, pathname)
    }

    // Another token's session is a 404 from here on.
    const session = sessions.get(caller, id)
    if (rest === undefined) {
      if (method === 'GET') return Response.json(session)
      if (method !== 'DELETE') throw notFound()
      if (caller.kind === 'view' && !caller.view.opens)
        throw new Refusal(403, 'not_allowed', 'This link does not allow this')
      const wants = { evidence: searchParams.get('evidence') === '1', force: searchParams.get('force') === '1' }
      return Response.json(await sessions.stop(caller, id, wants))
    }
    if (isLive) {
      const pictures = searchParams.get('pictures') !== '0'
      if (server.upgrade(request, { data: live.data(id, caller, { pictures, old: false }) })) return undefined
      throw new Refusal(400, 'bad_request', 'This route is a WebSocket')
    }
    return forSession(request, caller, id, rest, name, origin ?? `http://${host}`)
  }

  return async (request, server) => {
    try {
      return await route(request, server)
    } catch (error) {
      if (error instanceof Refusal) {
        const body: ErrorBody = { error: { code: error.code, message: error.message, ...error.more } }
        return Response.json(body, { status: error.status })
      }
      routes.log(`${request.method} failed: ${error instanceof Error ? error.message : String(error)}`)
      return Response.json({ error: { code: 'failed', message: 'The gate could not do this' } } satisfies ErrorBody, {
        status: 500,
      })
    }
  }
}
