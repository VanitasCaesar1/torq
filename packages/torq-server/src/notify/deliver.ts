// Sends one notice to one target (dashboard.md, "Notifications"). It never throws and never returns the target's URL or
// secret, or anything the other side answered: a failure is one short, fixed phrase, which the outbox and the console
// then show.
import { discordBody, emailMessage, slackBody, webhookBody, type Notice } from './message'

export interface Destination {
  kind: string
  url: string | null
  secret: string | null
  /** An email target's addresses, comma-separated. */
  addresses?: string | null
}

/** What an email needs besides the target: the Resend key (a Worker secret) and `settings.email_from`. */
export interface Mail {
  apiKey: string | undefined
  from: string | null
  /** Resend's `Idempotency-Key`: the same outbox row sent again after a timeout is delivered once. None for Send test. */
  idempotencyKey?: string
}

export const RESEND_URL = 'https://api.resend.com/emails'

export type Delivery = { ok: true } | { ok: false; error: string }

const TIMEOUT_MS = 5000
const encoder = new TextEncoder()

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, the value of `X-Torq-Signature`. The key is the secret's text. */
export async function signature(secret: string, body: string, now: Date): Promise<string> {
  const t = Math.floor(now.getTime() / 1000)
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
  return `t=${t},v1=${hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`${t}.${body}`)))}`
}

/**
 * Posts the notice. A redirect is not followed (a target can't send the request somewhere else), so it counts as a failure.
 * An email goes to Resend's API with the key in an `Authorization` header, which is the only place the key goes.
 */
export async function deliver(
  target: Destination,
  notice: Notice,
  send: typeof fetch,
  now: Date,
  mail?: Mail,
): Promise<Delivery> {
  let url = target.url
  const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'torq-notifier' }
  let body: string
  switch (target.kind) {
    case 'email': {
      if (!mail?.apiKey) return { ok: false, error: 'no_resend_key' }
      if (!mail.from) return { ok: false, error: 'no_email_from' }
      const to = (target.addresses ?? '').split(',').filter((address) => address !== '')
      if (to.length === 0) return { ok: false, error: 'no_addresses' }
      const { subject, text } = emailMessage(notice)
      body = JSON.stringify({ from: mail.from, to, subject, text })
      headers.authorization = `Bearer ${mail.apiKey}`
      if (mail.idempotencyKey) headers['idempotency-key'] = mail.idempotencyKey
      url = RESEND_URL
      break
    }
    case 'slack':
      if (!url) return { ok: false, error: 'no_url' }
      body = JSON.stringify(slackBody(notice))
      break
    case 'discord':
      if (!url) return { ok: false, error: 'no_url' }
      body = JSON.stringify(discordBody(notice))
      break
    case 'webhook':
      if (!url) return { ok: false, error: 'no_url' }
      body = JSON.stringify(webhookBody(notice))
      if (target.secret) headers['x-torq-signature'] = await signature(target.secret, body, now)
      break
    default:
      return { ok: false, error: `unsupported_kind` }
  }
  try {
    const response = await send(url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    // The answer's body is never read: it is not trusted, and it is not stored.
    await response.body?.cancel()
    return response.ok ? { ok: true } : { ok: false, error: `answered ${response.status}` }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error && error.name === 'TimeoutError' ? 'timed out' : 'could not connect',
    }
  }
}
