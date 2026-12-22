// The gate's routes (docs/designs/sim-host.md, "Every request" and "The gate's API"). The checks run in the order the
// design gives: `Host`, `Origin`, who it is, then whether they may.
import type { Database } from 'bun:sqlite'
import { availableParallelism, totalmem } from 'node:os'
import type { Server } from 'bun'
import { LIMITS, parseStartOrder, PROTOCOL, ProtocolError, type ErrorBody, type HostInfo } from '../protocol'
import { hostAllowed, notFound, originAllowed, Refusal, tokenOf } from './auth'
import type { Evidence } from './evidence'
import type { Files } from './files'
import type { Live, LiveData } from './live'
import type { Sessions } from './sessions'

export interface Routes {
  db: Database
  files: Files
  evidence: Evidence
  sessions: Sessions
  live: Live
  now: () => number
  name: string
  origin: string | null
  version: string
  emulator: string
  freeBytes: () => number
  log: (line: string) => void
}

/** A body that is not a file, read no further than its limit. */
async function readJson(request: Request): Promise<unknown> {
  const parts: Uint8Array[] = []
  let length = 0
  for await (const part of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    length += part.byteLength
    if (length > LIMITS.jsonBytes) throw new Refusal(413, 'too_large', 'The body is too large')
    parts.push(part)
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'))
  } catch {
    throw new Refusal(400, 'bad_request', 'The body is not JSON')
  }
}

export function handler(routes: Routes): (request: Request, server: Server<LiveData>) => Promise<Response | undefined> {
  const { db, files, evidence, sessions, live, origin } = routes

  async function route(request: Request, server: Server<LiveData>): Promise<Response | undefined> {
    const host = request.headers.get('host')
    if (!hostAllowed(host, origin)) throw new Refusal(421, 'wrong_host', 'This gate is not known by that name')
    if (!originAllowed(request.headers.get('origin'), host as string))
      throw new Refusal(403, 'wrong_origin', 'The request comes from another page')

    const { method } = request
    const { pathname, searchParams } = new URL(request.url)
    if (method === 'GET' && pathname === '/v1/health')
      return Response.json({ protocol: PROTOCOL, version: routes.version })

    const token = tokenOf(db, request.headers.get('authorization'), routes.now())
    if (token === null) throw new Refusal(401, 'not_signed_in', 'This needs a token that is known and has not ended')
    // A session token is for agent-device's routes only, of which this gate has none.
    if (token.kind === 'session') throw new Refusal(403, 'not_allowed', 'This token is not for this')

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
      } satisfies HostInfo)

    const file = /^\/v1\/files\/([0-9a-f]{64})$/.exec(pathname)?.[1]
    if (file !== undefined && method === 'PUT') {
      await files.store(token.id, file, request.body)
      return new Response(null, { status: 204 })
    }
    if (file !== undefined && method === 'HEAD') {
      if (files.size(token.id, file) === null) return new Response(null, { status: 404 })
      files.touch(token.id, file)
      return new Response(null, { status: 204 })
    }

    if (pathname === '/v1/sessions' && method === 'GET') return Response.json(sessions.list(token))
    if (pathname === '/v1/sessions' && method === 'POST') {
      const body = await readJson(request)
      let order
      try {
        order = parseStartOrder(body)
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error
        throw new Refusal(400, 'bad_request', error.message)
      }
      return Response.json(sessions.claim(token, order), { status: 201 })
    }

    const match = /^\/v1\/sessions\/([0-9a-z]{4})(\/live|\/files(?:\/.*)?)?$/.exec(pathname)
    if (match === null) throw notFound()
    const [, id = '', rest] = match
    if (rest === undefined) {
      if (method === 'GET') return Response.json(sessions.get(token, id))
      if (method === 'DELETE')
        return Response.json(await sessions.stop(token, id, searchParams.get('evidence') === '1'))
      throw notFound()
    }
    if (method !== 'GET') throw notFound()
    // Another token's session is a 404 from here on.
    sessions.get(token, id)
    if (rest === '/live') {
      if (server.upgrade(request, { data: live.data(id, token.id) })) return undefined
      throw new Refusal(400, 'bad_request', 'This route is a WebSocket')
    }
    if (rest === '/files') return Response.json(evidence.list(id))
    return evidence.serve(id, rest.slice('/files/'.length), request.headers.get('range'))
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
