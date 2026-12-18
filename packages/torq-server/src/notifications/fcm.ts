// The FCM sender (notifications.md, section 5, "FCM"): an OAuth token from the service account, `fetch` to the HTTP v1
// API, and FCM's answers mapped to `Outcome`s. FCM has no batch send, so every push is one request.
import { pemToDer } from 'torq-protocol'
import { MINUTE, SECOND, jittered, ladder, signJwt, type Outcome } from './provider'

/** Requests in flight at once. Starting value until the spike measures what FCM sustains (N13). */
export const FCM_MAX_CONCURRENT = 100
/** The OAuth token is replaced this long before it expires. */
const TOKEN_MARGIN_MS = 5 * MINUTE
/** A network error or a timeout. Bun does not retry a POST on a stale socket, so the delivery is tried again. */
const REQUEST_TIMEOUT_MS = 10 * SECOND
/** How long a project quota pauses the sender when FCM sends no `Retry-After`. */
export const FCM_DEFAULT_PAUSE_MS = 60 * SECOND
const RETRY_429 = [1 * MINUTE, 2 * MINUTE, 10 * MINUTE]
/** After 5 tries the delivery is `undelivered`; the delay before each retry starts at 10 s and doubles. */
const MAX_5XX_TRIES = 5
const BASE_5XX_MS = 10 * SECOND
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging'

export interface FcmAccount {
  project_id: string
  client_email: string
  private_key: string
}

export interface FcmRequest {
  /** The FCM request body, from `buildFcm`. */
  body: string
  /** The tries made before this one. */
  tries: number
}

export interface FcmSender {
  send(request: FcmRequest): Promise<Outcome>
  close(): Promise<void>
}

export interface FcmDeps {
  origin: string
  oauthUrl: string
  ca?: string
  fetch: typeof fetch
  now: () => number
  log: (line: string) => void
}

interface FcmDetail {
  '@type'?: string
  errorCode?: string
  fieldViolations?: { field?: string }[]
  violations?: { subject?: string; description?: string; quotaId?: string }[]
}

interface FcmError {
  error?: { code?: number; status?: string; message?: string; details?: FcmDetail[] }
}

const typed = (details: FcmDetail[], name: string) => details.find((detail) => detail['@type']?.endsWith(name))

/** An error whose answer could not be read, or the connection failed. */
class NoAnswer extends Error {}

export async function createFcmSender(account: FcmAccount, deps: FcmDeps): Promise<FcmSender> {
  const signingKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(account.private_key, 'PRIVATE KEY'),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  let access: { token: string; expiresAt: number } | null = null
  let refreshing: Promise<string> | null = null
  let open = 0
  const waiting: (() => void)[] = []
  let closing = false
  const init = (extra: RequestInit): RequestInit =>
    (deps.ca === undefined ? extra : { ...extra, tls: { ca: deps.ca } }) as RequestInit

  const acquire = (): Promise<void> => {
    if (open < FCM_MAX_CONCURRENT) {
      open++
      return Promise.resolve()
    }
    return new Promise((resolve) => waiting.push(resolve))
  }
  const release = () => {
    const next = waiting.shift()
    if (next) next()
    else open--
  }

  /** The access token, made once at a time and kept until 5 minutes before it expires. */
  function accessToken(forceNew: boolean): Promise<string> {
    if (!forceNew && access && deps.now() < access.expiresAt - TOKEN_MARGIN_MS) return Promise.resolve(access.token)
    refreshing ??= (async () => {
      try {
        const iat = Math.floor(deps.now() / 1000)
        const assertion = await signJwt(
          { alg: 'RS256', typ: 'JWT' },
          { iss: account.client_email, scope: SCOPE, aud: deps.oauthUrl, iat, exp: iat + 3600 },
          signingKey,
          'RSASSA-PKCS1-v1_5',
        )
        let response: Response
        try {
          response = await deps.fetch(
            deps.oauthUrl,
            init({
              method: 'POST',
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            }),
          )
        } catch {
          throw new NoAnswer()
        }
        const text = await response.text()
        if (!response.ok) {
          let code = `oauth_${response.status}`
          try {
            const error = (JSON.parse(text) as { error?: unknown }).error
            if (typeof error === 'string' && /^[a-z_]{1,40}$/.test(error)) code = `oauth_${error}`
          } catch {}
          // A refused assertion is a refused credential; a 5xx from Google is not.
          throw response.status >= 500 ? new NoAnswer() : new OAuthRefused(code)
        }
        const value = JSON.parse(text) as { access_token?: string; expires_in?: number }
        if (typeof value.access_token !== 'string') throw new NoAnswer()
        access = { token: value.access_token, expiresAt: deps.now() + (value.expires_in ?? 3600) * 1000 }
        return access.token
      } finally {
        refreshing = null
      }
    })()
    return refreshing
  }

  const url = `${deps.origin}/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`

  function retry5xx(reason: string, tries: number, retryAfterMs: number | null): Outcome {
    if (tries + 1 >= MAX_5XX_TRIES) return { kind: 'undelivered', reason }
    const backoff = jittered(BASE_5XX_MS * 2 ** tries)
    return { kind: 'retry', reason, delayMs: retryAfterMs ?? backoff }
  }

  async function attempt(request: FcmRequest, usedNewToken: boolean): Promise<Outcome> {
    let token: string
    try {
      token = await accessToken(false)
    } catch (error) {
      if (error instanceof OAuthRefused) return { kind: 'breaker', reason: error.message }
      return retry5xx('oauth_unreachable', request.tries, null)
    }
    let response: Response
    let text: string
    try {
      response = await deps.fetch(
        url,
        init({
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: request.body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        }),
      )
      text = await response.text()
    } catch {
      return retry5xx('network_error', request.tries, null)
    }
    if (response.status === 200) {
      let name: string | null = null
      try {
        const value = JSON.parse(text) as { name?: unknown }
        if (typeof value.name === 'string') name = value.name
      } catch {}
      return { kind: 'sent', providerId: name }
    }
    let error: FcmError['error'] = {}
    try {
      error = (JSON.parse(text) as FcmError).error ?? {}
    } catch {}
    const details = error.details ?? []
    const fcmCode = (typed(details, 'FcmError')?.errorCode as string | undefined) ?? null
    const named = fcmCode ?? error.status ?? ''
    // Only a plain word is kept as a reason; Google's own text is never stored.
    const code = /^[A-Za-z0-9_]{1,60}$/.test(named) ? named : `http_${response.status}`
    const status = response.status
    const retryAfter = Number(response.headers.get('retry-after'))
    const retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * SECOND : null

    if (status === 401 && fcmCode === null && error.status !== 'THIRD_PARTY_AUTH_ERROR') {
      // The access token expired. One new token and one more try; a second refusal is the credential's.
      if (usedNewToken) return { kind: 'breaker', reason: 'unauthenticated' }
      try {
        await accessToken(true)
      } catch (failure) {
        if (failure instanceof OAuthRefused) return { kind: 'breaker', reason: failure.message }
        return retry5xx('oauth_unreachable', request.tries, null)
      }
      return attempt(request, true)
    }
    if (code === 'THIRD_PARTY_AUTH_ERROR') {
      // Firebase's APNs or web credential is missing: an iOS token reached FCM, which is a Torq bug.
      deps.log('fcm: THIRD_PARTY_AUTH_ERROR (an iOS token reached FCM; a Torq bug)')
      return { kind: 'breaker', reason: code }
    }
    if (code === 'PERMISSION_DENIED') return { kind: 'breaker', reason: code }
    if (code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH') return { kind: 'bounced', reason: code }
    if (status === 400 && code === 'INVALID_ARGUMENT') {
      const field = (typed(details, 'BadRequest')?.fieldViolations ?? []).map((violation) => violation.field ?? '')[0]
      if (field === 'message.token' || field === 'message.fid') return { kind: 'bounced', reason: 'INVALID_ARGUMENT' }
      return {
        kind: 'undelivered',
        reason: field && /^[A-Za-z0-9_.[\]-]{1,80}$/.test(field) ? field : 'payload_too_large',
      }
    }
    if (status === 429 || code === 'QUOTA_EXCEEDED') {
      const delay = ladder(RETRY_429, request.tries + 1)
      if (delay === null) return { kind: 'undelivered', reason: 'QUOTA_EXCEEDED' }
      const violations = typed(details, 'QuotaFailure')?.violations ?? []
      const perDevice = violations.some((violation) =>
        /device|token/i.test(`${violation.subject ?? ''} ${violation.quotaId ?? ''} ${violation.description ?? ''}`),
      )
      const wait = retryAfterMs ?? FCM_DEFAULT_PAUSE_MS
      // A project quota holds every delivery of the sender; a device's own quota holds only that delivery.
      return perDevice
        ? { kind: 'retry', reason: 'QUOTA_EXCEEDED', delayMs: Math.max(delay, wait) }
        : { kind: 'retry', reason: 'QUOTA_EXCEEDED', delayMs: Math.max(delay, wait), pauseMs: wait }
    }
    if (status >= 500 || code === 'INTERNAL' || code === 'UNAVAILABLE')
      return retry5xx(code, request.tries, retryAfterMs)
    return { kind: 'undelivered', reason: code }
  }

  return {
    async send(request) {
      if (closing) return { kind: 'retry', reason: 'stopping', delayMs: jittered(MINUTE) }
      await acquire()
      try {
        return await attempt(request, false)
      } finally {
        release()
      }
    },
    async close() {
      closing = true
    },
  }
}

class OAuthRefused extends Error {}
