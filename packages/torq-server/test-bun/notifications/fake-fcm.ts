// A local HTTPS server that answers like FCM's HTTP v1 API and Google's OAuth token endpoint, with scripted answers.
// It uses the fixture certificate, which the server under test trusts as `ca`.
import { readFileSync } from 'node:fs'

const dir = new URL('./fixtures/', import.meta.url)
const cert = readFileSync(new URL('cert.pem', dir), 'utf8')
const key = readFileSync(new URL('key.pem', dir), 'utf8')

export interface FakeFcmAnswer {
  status?: number
  /** The JSON body. A 200 without one answers `{ name }`. */
  body?: unknown
  headers?: Record<string, string>
  delayMs?: number
}

export interface FakeFcmRequest {
  authorization: string
  json: { message?: Record<string, unknown> }
}

export interface FakeFcm {
  origin: string
  oauthUrl: string
  /** The sends, in order. */
  requests: FakeFcmRequest[]
  /** The token requests: each holds the JWT assertion. */
  tokenRequests: { assertion: string }[]
  /** Queues answers for sends, used one per request; after that the default answers 200. */
  script(...answers: FakeFcmAnswer[]): void
  /** Queues answers for token requests. */
  scriptToken(...answers: FakeFcmAnswer[]): void
  close(): Promise<void>
}

/** An FCM error answer in the shape Google sends: `error.status`, and `details` with the typed entries. */
export function fcmError(status: number, errorStatus: string, details: Record<string, unknown>[] = []): FakeFcmAnswer {
  return { status, body: { error: { code: status, message: 'scripted', status: errorStatus, details } } }
}

export const fcmErrorCode = (errorCode: string): Record<string, unknown> => ({
  '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
  errorCode,
})

export function createFakeFcm(): FakeFcm {
  const scripted: FakeFcmAnswer[] = []
  const scriptedTokens: FakeFcmAnswer[] = []
  const requests: FakeFcmRequest[] = []
  const tokenRequests: { assertion: string }[] = []
  let sent = 0
  let issued = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    tls: { cert, key },
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/token') {
        const form = new URLSearchParams(await request.text())
        tokenRequests.push({ assertion: form.get('assertion') ?? '' })
        const answer = scriptedTokens.shift() ?? {}
        if (answer.delayMs) await Bun.sleep(answer.delayMs)
        return Response.json(answer.body ?? { access_token: `fake-access-${++issued}`, expires_in: 3600 }, {
          status: answer.status ?? 200,
        })
      }
      if (url.pathname.endsWith('/messages:send')) {
        requests.push({
          authorization: request.headers.get('authorization') ?? '',
          json: (await request.json()) as FakeFcmRequest['json'],
        })
        const answer = scripted.shift() ?? {}
        if (answer.delayMs) await Bun.sleep(answer.delayMs)
        const status = answer.status ?? 200
        const body = answer.body ?? (status === 200 ? { name: `projects/shop-1234/messages/fake-${++sent}` } : {})
        return Response.json(body, { status, headers: answer.headers })
      }
      return new Response('not found', { status: 404 })
    },
  })
  return {
    origin: `https://127.0.0.1:${server.port}`,
    oauthUrl: `https://127.0.0.1:${server.port}/token`,
    requests,
    tokenRequests,
    script: (...answers) => void scripted.push(...answers),
    scriptToken: (...answers) => void scriptedTokens.push(...answers),
    close: () => server.stop(true),
  }
}
