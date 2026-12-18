// The APNs sender (notifications.md, section 5, "APNs connection" and "APNs provider token"): one `node:http2` session
// to Apple per credential and environment, the first request alone, then at most as many streams as the peer allows,
// and Apple's answers mapped to `Outcome`s. A request that fails on the connection is tried once more on a new session.
import http2 from 'node:http2'
import { pemToDer } from 'torq-protocol'
import { MINUTE, jittered, ladder, signJwt, type Outcome } from './provider'

/** The most streams open at once. Starting value until the spike measures what one session sustains (N12). */
export const APNS_MAX_STREAMS = 500
/** A provider token is replaced after 50 minutes; Apple refuses one older than 60. */
const TOKEN_MAX_AGE_MS = 50 * MINUTE
/** A new token is never made sooner than this after the last on one session (`TooManyProviderTokenUpdates`). */
const TOKEN_MIN_AGE_MS = 20 * MINUTE
/** A PING after an hour with no request keeps the session honest. */
const IDLE_PING_MS = 60 * MINUTE
/** After this many refusals in a row for a Torq bug, the session is closed, because APNs drops such connections. */
export const BUG_RECONNECT_AFTER = 100
/** Retry delays, as Apple asks: for 429 `TooManyRequests`, and for 500 and 503 (Apple sends no `Retry-After`). */
const RETRY_429 = [1 * MINUTE, 5 * MINUTE, 15 * MINUTE]
const RETRY_5XX = [15 * MINUTE, 30 * MINUTE, 60 * MINUTE]
/** A request with no answer after this long is a socket failure. Starting value. */
const REQUEST_TIMEOUT_MS = 30_000

export interface ApnsKey {
  keyP8: string
  keyId: string
  teamId: string
  topic: string
}

export interface ApnsRequest {
  token: string
  headers: Record<string, string>
  body: string
  /** The tries made before this one. */
  tries: number
}

export interface ApnsSender {
  send(request: ApnsRequest): Promise<Outcome>
  /** The `topic` of the key, for the payload. */
  readonly topic: string
  /** Streams open now, and the most there have been at once. */
  readonly open: number
  close(): Promise<void>
}

export interface ApnsDeps {
  origin: string
  /** PEM of an extra certificate authority: a test server's own certificate. */
  ca?: string
  /** Unix milliseconds. Tests move it. */
  now: () => number
  log: (line: string) => void
}

interface Answer {
  status: number
  headers: http2.IncomingHttpHeaders
  body: string
}

/** The session or the stream failed before Apple answered. */
class Disconnected extends Error {}

const BREAKER_REASONS = new Set([
  'InvalidProviderToken',
  'MissingProviderToken',
  'BadEnvironmentKeyIdInToken',
  'UnrelatedKeyIdInToken',
  'Forbidden',
  'BadTopic',
  'TopicDisallowed',
  'MissingTopic',
])
const BOUNCE_REASONS = new Set(['Unregistered', 'ExpiredToken', 'BadDeviceToken', 'DeviceTokenNotForTopic'])

/** Apple's reason is one CamelCase word. Anything else is dropped, so a stored reason is never text Apple chose freely. */
const WORD = /^[A-Za-z0-9_]{1,60}$/

function parseBody(text: string): { reason: string | null; timestamp: number | null } {
  try {
    const value = JSON.parse(text) as { reason?: unknown; timestamp?: unknown }
    return {
      reason: typeof value.reason === 'string' && WORD.test(value.reason) ? value.reason : null,
      timestamp: typeof value.timestamp === 'number' ? value.timestamp : null,
    }
  } catch {
    return { reason: null, timestamp: null }
  }
}

export async function createApnsSender(key: ApnsKey, deps: ApnsDeps): Promise<ApnsSender> {
  const signingKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(key.keyP8, 'PRIVATE KEY'),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  let session: http2.ClientHttp2Session | null = null
  let sessionNumber = 0
  let token: { jwt: string; madeAt: number; session: number } | null = null
  // True once the first request of a session has been answered. Until then one stream at a time.
  let settled = false
  let open = 0
  const waiting: (() => void)[] = []
  let tokenUpdateRefusals = 0
  let bugsInARow = 0
  let idle: ReturnType<typeof setTimeout> | null = null
  let closing = false

  const streamCap = (): number => {
    if (!settled) return 1
    const remote = session?.remoteSettings.maxConcurrentStreams
    return Math.max(1, Math.min(APNS_MAX_STREAMS, remote ?? 1))
  }
  const pump = () => {
    while (waiting.length > 0 && open < streamCap()) {
      open++
      waiting.shift()?.()
    }
  }
  const acquire = (): Promise<void> => new Promise((resolve) => (waiting.push(resolve), pump()))
  const release = () => {
    open--
    pump()
  }

  function drop(dead: http2.ClientHttp2Session) {
    if (session === dead) session = null
    if (!dead.destroyed) dead.destroy()
  }

  function connect(): http2.ClientHttp2Session {
    if (session && !session.closed && !session.destroyed) return session
    const created = http2.connect(deps.origin, deps.ca === undefined ? {} : { ca: deps.ca })
    session = created
    sessionNumber++
    settled = false
    created.on('remoteSettings', () => pump())
    created.on('goaway', (code, _last, data) => {
      // The reason is Apple's JSON, such as `{"reason":"Shutdown"}`. It is logged; the streams the server did not
      // handle fail and are tried again on a new session.
      deps.log(`apns: GOAWAY ${code} ${data ? data.toString('utf8').slice(0, 200) : ''}`.trim())
      if (session === created) session = null
    })
    created.on('error', (error) => {
      deps.log(`apns: session error ${(error as NodeJS.ErrnoException).code ?? error.name}`)
      drop(created)
    })
    created.on('close', () => drop(created))
    return created
  }

  function armIdlePing() {
    if (idle) clearTimeout(idle)
    idle = setTimeout(() => {
      const current = session
      if (!current || current.closed || current.destroyed) return
      current.ping((error) => {
        if (error) drop(current)
        else armIdlePing()
      })
    }, IDLE_PING_MS)
    idle.unref()
  }

  async function providerToken(forceNew: boolean): Promise<string | null> {
    const now = deps.now()
    const current = token && token.session === sessionNumber ? token : null
    if (current && !forceNew && now - current.madeAt < TOKEN_MAX_AGE_MS) return current.jwt
    // A second token on one session within 20 minutes would be refused by Apple, so it is not made.
    if (current && now - current.madeAt < TOKEN_MIN_AGE_MS) return null
    const jwt = await signJwt(
      { alg: 'ES256', kid: key.keyId },
      { iss: key.teamId, iat: Math.floor(now / 1000) },
      signingKey,
      { name: 'ECDSA', hash: 'SHA-256' },
    )
    token = { jwt, madeAt: now, session: sessionNumber }
    return jwt
  }

  function exchange(request: ApnsRequest, jwt: string): Promise<Answer> {
    return new Promise((resolve, reject) => {
      let stream: http2.ClientHttp2Stream
      try {
        stream = connect().request({
          ':method': 'POST',
          ':path': `/3/device/${request.token}`,
          authorization: `bearer ${jwt}`,
          ...request.headers,
          // The path holds the device token and the header the provider token: neither goes into HPACK's dynamic table.
          [http2.sensitiveHeaders]: [':path', 'authorization'],
        })
      } catch {
        reject(new Disconnected())
        return
      }
      let status = 0
      let headers: http2.IncomingHttpHeaders = {}
      const chunks: Buffer[] = []
      let done = false
      const finish = (action: () => void) => {
        if (done) return
        done = true
        clearTimeout(timer)
        action()
      }
      const timer = setTimeout(() => {
        stream.close(http2.constants.NGHTTP2_CANCEL)
        finish(() => reject(new Disconnected()))
      }, REQUEST_TIMEOUT_MS)
      stream.on('response', (received) => {
        status = Number(received[':status'] ?? 0)
        headers = received
        settled = true
        pump()
      })
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      // A stream that ends or closes with no response headers was cut by the session, a GOAWAY for one.
      const settle = () =>
        finish(() =>
          status === 0
            ? reject(new Disconnected())
            : resolve({ status, headers, body: Buffer.concat(chunks).toString('utf8') }),
        )
      stream.on('end', settle)
      stream.on('error', () => finish(() => reject(new Disconnected())))
      stream.on('close', settle)
      stream.end(request.body)
    })
  }

  /** One try, with the retries the sender makes by itself: a new token once, and a new session once. */
  async function attempt(request: ApnsRequest, usedNewToken: boolean, reconnected: boolean): Promise<Outcome> {
    // The session comes first: a provider token belongs to the session it was made for.
    try {
      connect()
    } catch {
      return retryLater('Disconnected', request.tries, RETRY_5XX)
    }
    const jwt = await providerToken(false)
    if (jwt === null) return { kind: 'breaker', reason: 'TooManyProviderTokenUpdates' }
    let answer: Answer
    try {
      answer = await exchange(request, jwt)
    } catch (error) {
      if (!(error instanceof Disconnected)) throw error
      if (session) drop(session)
      if (reconnected) return retryLater('Disconnected', request.tries, RETRY_5XX)
      return attempt(request, usedNewToken, true)
    }
    armIdlePing()
    const { reason, timestamp } = parseBody(answer.body)
    const status = answer.status
    if (status === 200) {
      bugsInARow = 0
      tokenUpdateRefusals = 0
      const id = answer.headers['apns-id']
      return { kind: 'sent', providerId: typeof id === 'string' ? id : null }
    }
    if (status === 410 || (status === 400 && reason !== null && BOUNCE_REASONS.has(reason))) {
      return {
        kind: 'bounced',
        reason: reason ?? 'Unregistered',
        ...(timestamp === null ? {} : { answeredAtMs: timestamp }),
      }
    }
    if (status === 403 && reason === 'ExpiredProviderToken') {
      if (usedNewToken) return { kind: 'breaker', reason }
      const fresh = await providerToken(true)
      if (fresh === null) {
        // The token is younger than 20 minutes and Apple says it expired: this server's clock is wrong.
        deps.log('apns: ExpiredProviderToken for a token under 20 minutes old; the server clock may be wrong')
        return { kind: 'breaker', reason }
      }
      return attempt(request, true, reconnected)
    }
    if (status === 429 && reason === 'TooManyProviderTokenUpdates') {
      tokenUpdateRefusals++
      if (tokenUpdateRefusals >= 2) return { kind: 'breaker', reason }
      return retryLater(reason, request.tries, RETRY_429)
    }
    if (reason !== null && BREAKER_REASONS.has(reason)) return { kind: 'breaker', reason }
    if (status === 429) return retryLater(reason ?? 'TooManyRequests', request.tries, RETRY_429)
    if (status === 400 && reason === 'IdleTimeout') {
      if (session) drop(session)
      if (reconnected) return retryLater(reason, request.tries, RETRY_5XX)
      return attempt(request, usedNewToken, true)
    }
    if (status >= 500) {
      // The session is dropped so the next try opens a new one, as Apple asks after a 500 or 503.
      if (session) drop(session)
      return retryLater(reason ?? `http_${status}`, request.tries, RETRY_5XX)
    }
    if (status === 413) return { kind: 'undelivered', reason: 'payload_too_large' }
    // Any other 4xx is a bug in what Torq sent. It is logged, and the session is renewed after a long run of them.
    bugsInARow++
    deps.log(`apns: ${status} ${reason ?? 'no reason'} for a push (a Torq bug)`)
    if (bugsInARow >= BUG_RECONNECT_AFTER) {
      bugsInARow = 0
      if (session) drop(session)
    }
    return { kind: 'undelivered', reason: reason ?? `http_${status}` }
  }

  function retryLater(reason: string, tries: number, steps: readonly number[]): Outcome {
    const delayMs = ladder(steps, tries + 1)
    return delayMs === null ? { kind: 'undelivered', reason } : { kind: 'retry', reason, delayMs }
  }

  return {
    topic: key.topic,
    get open() {
      return open
    },
    async send(request) {
      if (closing) return { kind: 'retry', reason: 'stopping', delayMs: jittered(MINUTE) }
      await acquire()
      try {
        return await attempt(request, false, false)
      } finally {
        release()
      }
    },
    async close() {
      closing = true
      if (idle) clearTimeout(idle)
      const current = session
      session = null
      if (!current || current.destroyed) return
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => (current.destroy(), resolve()), 2000)
        force.unref()
        current.close(() => (clearTimeout(force), resolve()))
      })
    },
  }
}
