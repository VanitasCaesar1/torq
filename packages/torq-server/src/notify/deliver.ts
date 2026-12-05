// Sends one notice to one target (dashboard.md, "Notifications"). It never throws and never returns the target's URL or
// secret, or anything the other side answered: a failure is one short, fixed phrase, which the outbox and the console
// then show.
import { discordBody, slackBody, webhookBody, type Notice } from './message'

export interface Destination {
  kind: string
  url: string | null
  secret: string | null
}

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

/** Posts the notice. A redirect is not followed (a target can't send the request somewhere else), so it counts as a failure. */
export async function deliver(target: Destination, notice: Notice, send: typeof fetch, now: Date): Promise<Delivery> {
  if (!target.url) return { ok: false, error: 'no_url' }
  const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'torq-notifier' }
  let body: string
  switch (target.kind) {
    case 'slack':
      body = JSON.stringify(slackBody(notice))
      break
    case 'discord':
      body = JSON.stringify(discordBody(notice))
      break
    case 'webhook':
      body = JSON.stringify(webhookBody(notice))
      if (target.secret) headers['x-torq-signature'] = await signature(target.secret, body, now)
      break
    default:
      return { ok: false, error: `unsupported_kind` }
  }
  try {
    const response = await send(target.url, {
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
