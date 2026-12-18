// A local HTTP/2 server that answers like APNs, with scripted answers. It uses the fixture certificate, which the
// server under test trusts as `ca`. It starts with one stream allowed and raises that to 100 after its first answer, as
// APNs does after a request with a valid token succeeds, and it records the most streams it ever saw open at once.
import { readFileSync } from 'node:fs'
import http2 from 'node:http2'

const dir = new URL('./fixtures/', import.meta.url)
const cert = readFileSync(new URL('cert.pem', dir), 'utf8')
const key = readFileSync(new URL('key.pem', dir), 'utf8')

export interface FakeApnsAnswer {
  status?: number
  reason?: string
  /** Milliseconds since the epoch, as in APNs's 410 body. */
  timestamp?: number
  apnsId?: string
  /** Sends GOAWAY and closes the session instead of answering. */
  goaway?: boolean
  /** Waits this long before answering. */
  delayMs?: number
}

export interface FakeApnsRequest {
  path: string
  token: string
  headers: http2.IncomingHttpHeaders
  body: string
  /** The `authorization` bearer's JWT. */
  jwt: string
  json: Record<string, unknown> | null
  /** The streams open when this one started, itself included. */
  openAtStart: number
}

export interface FakeApns {
  origin: string
  requests: FakeApnsRequest[]
  /** Queues answers, used one per request; after that the default answers 200. */
  script(...answers: FakeApnsAnswer[]): void
  /** Streams open now, and the most at once. */
  readonly open: number
  readonly peak: number
  /** Sessions the server has accepted, one per connection. */
  readonly sessions: number
  /** The limit the server advertises now. */
  readonly limit: number
  /** Requests that began while more streams were open than the limit allowed. */
  readonly violations: number
  close(): Promise<void>
}

export async function createFakeApns(options: { firstLimit?: number; laterLimit?: number } = {}): Promise<FakeApns> {
  const firstLimit = options.firstLimit ?? 1
  const laterLimit = options.laterLimit ?? 100
  const scripted: FakeApnsAnswer[] = []
  const requests: FakeApnsRequest[] = []
  const sockets = new Set<http2.ServerHttp2Session>()
  let open = 0
  let peak = 0
  let limit = firstLimit
  let violations = 0
  let sessions = 0
  let answered = 0
  const server = http2.createSecureServer({ cert, key, settings: { maxConcurrentStreams: firstLimit } })
  server.on('session', (session) => {
    sessions++
    sockets.add(session)
    session.on('close', () => sockets.delete(session))
    session.on('error', () => {})
  })
  server.on('stream', (stream: http2.ServerHttp2Stream, headers) => {
    open++
    peak = Math.max(peak, open)
    if (open > limit) violations++
    const chunks: Buffer[] = []
    stream.on('data', (chunk: Buffer) => chunks.push(chunk))
    stream.on('close', () => {
      open--
    })
    stream.on('error', () => {})
    stream.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const path = String(headers[':path'] ?? '')
      const authorization = String(headers.authorization ?? '')
      let json: Record<string, unknown> | null = null
      try {
        json = JSON.parse(text) as Record<string, unknown>
      } catch {}
      requests.push({
        path,
        token: path.split('/').pop() ?? '',
        headers,
        body: text,
        jwt: authorization.replace(/^bearer /i, ''),
        json,
        openAtStart: open,
      })
      const answer = scripted.shift() ?? {}
      const respond = () => {
        if (stream.destroyed || stream.closed) return
        if (answer.goaway) {
          stream.session?.goaway(0, 0, Buffer.from(JSON.stringify({ reason: answer.reason ?? 'Shutdown' })))
          stream.session?.destroy()
          return
        }
        const status = answer.status ?? 200
        stream.respond({
          ':status': status,
          'apns-id': answer.apnsId ?? `fake-apns-${++answered}`,
          'content-type': 'application/json',
        })
        stream.end(
          status === 200
            ? ''
            : JSON.stringify({
                reason: answer.reason ?? 'BadRequest',
                ...(answer.timestamp ? { timestamp: answer.timestamp } : {}),
              }),
        )
        // APNs lets a provider open more streams after its first request with a valid token succeeded.
        if (status === 200 && limit === firstLimit && laterLimit !== firstLimit) {
          limit = laterLimit
          stream.session?.settings({ maxConcurrentStreams: laterLimit })
        }
      }
      if (answer.delayMs) setTimeout(respond, answer.delayMs)
      else respond()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    origin: `https://127.0.0.1:${port}`,
    requests,
    script: (...answers) => void scripted.push(...answers),
    get open() {
      return open
    },
    get peak() {
      return peak
    },
    get sessions() {
      return sessions
    },
    get limit() {
      return limit
    },
    get violations() {
      return violations
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const session of sockets) session.destroy()
        server.close(() => resolve())
      }),
  }
}
