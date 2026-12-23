// The gate's routes for agent-device (docs/designs/sim-host.md, "Agents"). A request is read, looked up in the list,
// written out again and sent to the slot with the slot's own secret. What the slot answers is a stranger's: it goes
// out with a content type the gate chooses, and without the secret.
import type { Database } from 'bun:sqlite'
import { maskAll } from '../../../ship/redact'
import { LIMITS, type AgentAccess, type Session } from '../protocol'
import {
  AGENT_DEVICE_VERSION,
  agentRefusal,
  AgentRefused,
  isAgentReadRoute,
  parseAgentRequest,
  readLimited,
  type AgentRequest,
} from './agent-commands'
import { createSessionToken, notFound, Refusal, tokenLives, type Token } from './auth'
import type { Sessions } from './sessions'
import type { Slot } from './slots'

/** A command is long over by then. Its own limits are shorter. */
const COMMAND_MS = 15 * 60_000
/** An answer of agent-device's: a snapshot, or a file it left to fetch. */
const ANSWER_BYTES = 2 * LIMITS.shotBytes
/** Requests of one session that may wait at once. Each may hold an answer of that size. */
const AT_ONCE = 4
const LEASED = 'Device is already leased: another agent holds this sim until it runs `close`, or 5 minutes pass.'
const HELD =
  'Another agent holds this sim through the MCP server or the JavaScript client, until it runs `close` or the session ends.'

export interface AgentRoutes {
  db: Database
  sessions: Sessions
  now: () => number
  random: (bytes: number) => Uint8Array
  /** The slots' secrets, which no answer may hold. */
  secrets: string[]
}

export function openAgentRoutes({ db, sessions, now, random, secrets }: AgentRoutes) {
  /** The requests that wait for a slot, with the token of each. */
  const waiting = new Set<{ token: number; cut: AbortController }>()
  const atOnce = new Map<string, number>()

  /** `POST /v1/sessions/:id/agent`. */
  function access(token: Token, session: Session, base: string): Response {
    if (session.state === 'ended') throw new Refusal(409, 'ended', 'The session has ended')
    const secret = createSessionToken(db, { session: session.id, parent: token.id, now: now(), random })
    sessions.wantsAgent(session.id)
    return Response.json({
      token: secret,
      baseUrl: `${base}/v1/sessions/${session.id}/agent-device`,
      session: `torq-${session.id}`,
      applicationId: session.app.applicationId,
      version: AGENT_DEVICE_VERSION,
    } satisfies AgentAccess)
  }

  const clean = (text: string): string => secrets.reduce((left, secret) => left.replaceAll(secret, '***'), text)
  const full = (id: string): boolean => (atOnce.get(id) ?? 0) >= AT_ONCE

  /** A second agent is refused in words that don't say why, or that tell it to take another device. */
  async function explained(response: Response, lease: boolean): Promise<Response> {
    const said = (await response.clone().json()) as {
      error?: { message: string; data?: { code?: string; message?: string; details?: { reason?: string } } }
    }
    const data = said.error?.data
    // The slot's own refusal, while a person drives, has its words.
    if (said.error === undefined || data?.code !== 'DEVICE_IN_USE' || data.details?.reason === 'human_control_active')
      return response
    said.error.message = data.message = lease ? LEASED : HELD
    return Response.json(said, { status: response.status })
  }

  /** The headers of agent-device's own pass, but not the two that say who asks. */
  function ownHeaders(from: Headers): Headers {
    const headers = new Headers()
    for (const [key, value] of from)
      if (key.startsWith('x-agent-device-') && key !== 'x-agent-device-token' && key !== 'x-agent-device-tenant')
        headers.set(key, value.slice(0, 1000))
    return headers
  }

  /** What the slot answered, or null when it can't be passed on. */
  async function answer(response: Response, type: 'application/json' | 'application/octet-stream') {
    const body = await readLimited(response.body, ANSWER_BYTES)
    if (body === null) return null
    const headers = ownHeaders(response.headers)
    for (const [key, value] of headers) headers.set(key, clean(value))
    headers.set('content-type', type)
    headers.set('x-content-type-options', 'nosniff')
    headers.set('content-security-policy', 'sandbox')
    const range = response.headers.get('content-range')
    if (range !== null && /^bytes [\d*/ -]{1,60}$/.test(range)) headers.set('content-range', range)
    if (type === 'application/octet-stream')
      return secrets.some((secret) => Buffer.from(body).includes(secret))
        ? null
        : new Response(body, { status: response.status, headers })
    const text = clean(Buffer.from(body).toString('utf8'))
    try {
      if (typeof JSON.parse(text) !== 'object') return null
    } catch {
      return null
    }
    return new Response(text, { status: response.status, headers })
  }

  /**
   * Sends a request on. It ends when its caller goes away, when its token or its session ends, and after 15 minutes.
   */
  async function forward(
    turn: { slot: Slot; ended: AbortSignal },
    token: number,
    session: string,
    route: string,
    request: Request,
    type: 'application/json' | 'application/octet-stream',
    body?: string,
  ): Promise<Response | null> {
    const headers = ownHeaders(request.headers)
    if (body !== undefined) headers.set('content-type', 'application/json')
    // A file belongs to the tenant its command named, and the daemon gives it to no other. With this header on a
    // command it would ask for a lease that only agent-device's command line takes.
    const tenant = request.headers.get('x-agent-device-tenant')
    if (route.startsWith('artifacts/') && tenant !== null && /^[A-Za-z0-9._-]{1,128}$/.test(tenant))
      headers.set('x-agent-device-tenant', tenant)
    const one = { token, cut: new AbortController() }
    const signal = AbortSignal.any([request.signal, one.cut.signal, turn.ended, AbortSignal.timeout(COMMAND_MS)])
    waiting.add(one)
    atOnce.set(session, (atOnce.get(session) ?? 0) + 1)
    try {
      const response = await turn.slot.agent(route, { method: request.method, headers, body, signal })
      return await answer(response, type)
    } catch (error) {
      if (one.cut.signal.aborted) throw new Refusal(401, 'not_signed_in', 'The token of this request has ended')
      throw error
    } finally {
      waiting.delete(one)
      const left = (atOnce.get(session) as number) - 1
      if (left === 0) atOnce.delete(session)
      else atOnce.set(session, left)
    }
  }

  /** Ends the requests whose token has been revoked or has expired. */
  function tick(): void {
    for (const one of waiting) if (!tokenLives(db, one.token, now())) one.cut.abort()
  }

  async function command(
    request: Request,
    token: number,
    session: Session,
    route: string,
    body: Uint8Array | null,
  ): Promise<Response> {
    if (body === null) return agentRefusal('bad_request', null, 'The request is larger than 1 MB')
    let asked: AgentRequest
    try {
      const mask = (text: string): string => maskAll(text, secrets)
      asked = parseAgentRequest(Buffer.from(body).toString('utf8'), session.app, mask)
    } catch (error) {
      if (!(error instanceof AgentRefused)) throw error
      return agentRefusal(error.why, error.rpcId, error.message)
    }
    if (full(session.id)) return agentRefusal('busy', asked.rpcId)
    const turn = sessions.agent(session.id, asked)
    if ('refused' in turn) return agentRefusal(turn.refused, asked.rpcId)
    try {
      const response = await forward(turn, token, session.id, route, request, 'application/json', asked.send)
      if (response !== null)
        return response.ok ? response : await explained(response, asked.command === 'lease_allocate')
    } catch (error) {
      if (error instanceof Refusal) throw error
      // A slot that gave no answer. What a person's turn has to do with it is said below.
    } finally {
      turn.done()
    }
    return agentRefusal(sessions.taken(session.id) ?? 'failed', asked.rpcId)
  }

  /**
   * `ANY /v1/sessions/:id/agent-device/*`. The caller may see the session: that was looked at. `body` is a POST's, or
   * null when it is too large.
   */
  async function route(
    request: Request,
    token: number,
    session: Session,
    path: string,
    body: Uint8Array | null,
  ): Promise<Response> {
    const { method } = request
    if (method === 'GET' && path === 'health') {
      if (session.state === 'ended') throw new Refusal(409, 'ended', 'The session has ended')
      return Response.json({
        ok: true,
        service: 'agent-device-proxy',
        version: AGENT_DEVICE_VERSION,
        rpcProtocolVersion: 3,
        capabilities: ['checked-rpc'],
      })
    }
    if (method === 'POST' && (path === 'rpc' || path === 'rpc/checked'))
      return command(request, token, session, path, body)
    if (method !== 'GET' || !isAgentReadRoute(path, session.id)) throw notFound()
    const refusal = (why: string, status = 409) => Response.json({ ok: false, error: why, code: 'COMMAND_FAILED' }, { status }) // prettier-ignore
    if (full(session.id)) return refusal('Too many requests for this sim at once. Try again in a few seconds.', 429)
    const turn = sessions.agent(session.id, { change: false, tape: null })
    if ('refused' in turn) return refusal(`The sim does not answer this now (${turn.refused})`)
    // What a command left, or its diagnostics, which are lines of JSON and no one document. Only the list is JSON.
    const type = path === 'artifacts' ? 'application/json' : 'application/octet-stream'
    try {
      const response = await forward(turn, token, session.id, path, request, type)
      return response ?? refusal('The sim gave no usable answer')
    } catch (error) {
      if (error instanceof Refusal) throw error
      return refusal('The sim gave no answer')
    } finally {
      turn.done()
    }
  }

  return { access, route, tick }
}
