// Notification webhooks (notifications.md, sections 5 and 9): the routes' targets, and the sender that engine slices
// run. An event is a `notify_events` row (`events.ts`). A slice picks the due ones, hands them to the sender after its
// commit, and writes what came back in its next slice, as it does for push deliveries. At most 50 events wait in the
// sender and at most 10 are in flight.
//
// Every request goes through the guarded fetch (`https` only, no private addresses, no redirects) and carries
// `X-Torq-Signature`, the same HMAC as an alert webhook's. A failure is retried on the alert schedule. The sender never
// logs or stores the URL, the secret or anything the target answered.
import type { Database } from 'bun:sqlite'
import type {
  NotifyCreateWebhookResponse,
  NotifyTestWebhookResponse,
  NotifyWebhook,
  NotifyWebhooksResponse,
} from 'torq-protocol'
import { signature } from '../alerts/deliver'
import { checkTargetUrl } from '../alerts/url'
import { LAST_ERROR_AFTER, MAX_ATTEMPTS, RETRY_AFTER_MINUTES } from '../checks/alerts'
import { randomToken } from '../encoding'
import { NotifyHttpError } from './errors'
import { WEBHOOK_EVENTS, type WebhookEvent } from './events'
import { ulid } from './ids'

/** Webhooks of one app. */
export const MAX_WEBHOOKS = 10
/** The most events a slice hands to the sender, and the most the sender holds. */
export const EVENT_BATCH = 50
/** The most requests in flight. */
export const EVENTS_IN_FLIGHT = 10
const TIMEOUT_MS = 5000

const bad = (message: string) => new NotifyHttpError('invalid_request', message)

// ---- The routes --------------------------------------------------------------------------------------------------

export interface WebhookRequest {
  url: string
  events: WebhookEvent[]
}

/** Checks the body of `POST …/webhooks`. The URL is checked as an alert webhook's is. */
export function parseWebhook(body: Record<string, unknown>): WebhookRequest {
  for (const name of Object.keys(body))
    if (name !== 'url' && name !== 'events') throw bad(`${name} is not a field of a webhook`)
  const url = checkTargetUrl(body.url)
  const { events } = body
  if (!Array.isArray(events) || events.length === 0) throw bad(`events must be a list of ${WEBHOOK_EVENTS.join(', ')}`)
  for (const event of events) {
    if (typeof event !== 'string' || !(WEBHOOK_EVENTS as readonly string[]).includes(event)) {
      throw bad(`events must be from ${WEBHOOK_EVENTS.join(', ')}`)
    }
  }
  return { url, events: [...new Set(events as WebhookEvent[])] }
}

interface WebhookRow {
  id: string
  url: string
  events: string
  enabled: number
  last_error: string | null
  last_error_at: string | null
  created_at: string
}

/** A URL can carry a token in its path, as alert targets' can, so a listing names the host only. */
const hostOf = (url: string): string => {
  const parsed = new URL(url)
  return `${parsed.origin}${parsed.pathname === '/' && parsed.search === '' ? '' : '/…'}`
}

/** `GET …/webhooks`. The secret and the path of the URL are never listed. */
export function listWebhooks(db: Database, appId: string): NotifyWebhooksResponse {
  const rows = db
    .query(
      `SELECT id, url, events, enabled, last_error, last_error_at, created_at FROM notify_webhooks WHERE app_id = ?
       ORDER BY created_at, id`,
    )
    .all(appId) as WebhookRow[]
  const items: NotifyWebhook[] = rows.map((row) => ({
    id: row.id,
    url: hostOf(row.url),
    events: JSON.parse(row.events) as string[],
    enabled: row.enabled === 1,
    lastError: row.last_error,
    lastErrorAt: row.last_error_at,
    createdAt: row.created_at,
  }))
  return { items }
}

/** `POST …/webhooks`: the answer is the only time the secret is shown. */
export function createWebhook(
  db: Database,
  appId: string,
  request: WebhookRequest,
  actor: string,
  now: Date,
): NotifyCreateWebhookResponse {
  return db
    .transaction((): NotifyCreateWebhookResponse => {
      const count = db.query('SELECT COUNT(*) AS n FROM notify_webhooks WHERE app_id = ?').get(appId) as { n: number }
      if (count.n >= MAX_WEBHOOKS) throw new NotifyHttpError('conflict', `an app has at most ${MAX_WEBHOOKS} webhooks`)
      const at = now.toISOString()
      const id = ulid(now.getTime())
      const secret = `whsec_${randomToken(32)}`
      db.query(
        `INSERT INTO notify_webhooks (id, app_id, url, secret, events, enabled, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      ).run(id, appId, request.url, secret, JSON.stringify(request.events), actor, at)
      db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
        at,
        actor,
        'notify.webhook.create',
        appId,
        JSON.stringify({ id, events: request.events }),
      )
      return { id, secret }
    })
    .immediate()
}

/** `DELETE …/webhooks/:id`: the webhook and the events that wait for it. */
export function removeWebhook(db: Database, appId: string, id: string, actor: string, now: Date): void {
  db.transaction(() => {
    const removed = db.query('DELETE FROM notify_webhooks WHERE id = ? AND app_id = ?').run(id, appId)
    if (removed.changes === 0) throw new NotifyHttpError('webhook', 'no such webhook')
    db.query('DELETE FROM notify_events WHERE webhook_id = ?').run(id)
    db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
      now.toISOString(),
      actor,
      'notify.webhook.remove',
      appId,
      JSON.stringify({ id }),
    )
  }).immediate()
}

/** `POST …/webhooks/:id/test`: one signed `webhook.test` event, sent now. `status` is 0 when nothing answered. */
export async function testWebhook(
  db: Database,
  send: typeof fetch,
  appId: string,
  id: string,
  now: Date,
): Promise<NotifyTestWebhookResponse> {
  const row = db.query('SELECT url, secret FROM notify_webhooks WHERE id = ? AND app_id = ?').get(id, appId) as {
    url: string
    secret: string
  } | null
  if (!row) throw new NotifyHttpError('webhook', 'no such webhook')
  const eventId = ulid(now.getTime())
  const payload = JSON.stringify({ id: eventId, type: 'webhook.test', appId, createdAt: now.toISOString() })
  const result = await post(send, { url: row.url, secret: row.secret, type: 'webhook.test', payload }, now)
  return { status: result.status }
}

// ---- The sender --------------------------------------------------------------------------------------------------

/** An event ready to send, with its webhook's address and secret. Never logged. */
export interface EventJob {
  id: string
  webhookId: string
  url: string
  secret: string
  type: string
  payload: string
  /** The tries made before this one. */
  attempts: number
}

export interface EventAnswer {
  job: EventJob
  ok: boolean
  /** A short fixed phrase, never the target's answer. */
  error: string | null
}

async function post(
  send: typeof fetch,
  job: Pick<EventJob, 'url' | 'secret' | 'type' | 'payload'>,
  now: Date,
): Promise<{ ok: boolean; status: number; error: string | null }> {
  try {
    const response = await send(job.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'torq-notifier',
        'x-torq-event': job.type,
        'x-torq-signature': await signature(job.secret, job.payload, now),
      },
      body: job.payload,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    // The answer's body is never read: it is not trusted, and it is not stored.
    await response.body?.cancel()
    return { ok: response.ok, status: response.status, error: response.ok ? null : `answered ${response.status}` }
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: error instanceof Error && error.name === 'TimeoutError' ? 'timed out' : 'could not connect',
    }
  }
}

export interface WebhookSender {
  /** Queues an event. The answer arrives through `onAnswer`. */
  dispatch(job: EventJob): void
  /** True while the event is queued or in flight, so a slice does not pick it again. */
  has(id: string): boolean
  /** Events queued or in flight. */
  readonly pending: number
  /** Resolves when none is pending. */
  idle(): Promise<void>
}

export function createWebhookSender(deps: {
  fetch: typeof fetch
  /** Unix milliseconds, for the signature. Tests move it. */
  now: () => number
  onAnswer: (answer: EventAnswer) => void
}): WebhookSender {
  const queue: EventJob[] = []
  const known = new Set<string>()
  let active = 0
  let waiters: (() => void)[] = []

  async function run(job: EventJob): Promise<void> {
    const result = await post(deps.fetch, job, new Date(deps.now()))
    active--
    known.delete(job.id)
    deps.onAnswer({ job, ok: result.ok, error: result.error })
    pump()
    if (known.size === 0) {
      const done = waiters
      waiters = []
      for (const resolveWaiter of done) resolveWaiter()
    }
  }

  function pump(): void {
    while (active < EVENTS_IN_FLIGHT) {
      const job = queue.shift()
      if (!job) return
      active++
      void run(job)
    }
  }

  return {
    dispatch(job) {
      known.add(job.id)
      queue.push(job)
      pump()
    },
    has: (id) => known.has(id),
    get pending() {
      return known.size
    },
    idle: () => (known.size === 0 ? Promise.resolve() : new Promise((resolve) => waiters.push(resolve))),
  }
}

/** Picks the events that are due, up to `room`, leaving out the ones the sender already holds. */
export function pickEvents(
  db: Database,
  now: Date,
  room: number,
  held: (id: string) => boolean,
  heldCount: number,
): EventJob[] {
  if (room <= 0) return []
  const rows = db
    .query(
      `SELECT e.id, e.webhook_id, e.type, e.payload, e.attempts, w.url, w.secret
       FROM notify_events e JOIN notify_webhooks w ON w.id = e.webhook_id
       WHERE e.sent_at IS NULL AND e.next_at <= ?1 AND w.enabled = 1
       ORDER BY e.next_at LIMIT ?2`,
    )
    .all(now.toISOString(), room + heldCount) as {
    id: string
    webhook_id: string
    type: string
    payload: string
    attempts: number
    url: string
    secret: string
  }[]
  return rows
    .filter((row) => !held(row.id))
    .slice(0, room)
    .map((row) => ({
      id: row.id,
      webhookId: row.webhook_id,
      url: row.url,
      secret: row.secret,
      type: row.type,
      payload: row.payload,
      attempts: row.attempts,
    }))
}

/**
 * Writes what a target answered. A success ends the event. A failure waits for the next time on the alert schedule, and
 * the last one gives up: the event is ended with its error. The webhook shows `last_error` from the fourth failed try on,
 * and until a send works. It runs inside the engine's transaction.
 */
export function writeEventAnswer(db: Database, answer: EventAnswer, now: Date): void {
  const { job } = answer
  const at = now.toISOString()
  if (answer.ok) {
    db.query('UPDATE notify_events SET attempts = ?2, sent_at = ?3, next_at = NULL, error = NULL WHERE id = ?1').run(
      job.id,
      job.attempts + 1,
      at,
    )
    db.query(
      'UPDATE notify_webhooks SET last_error = NULL, last_error_at = NULL WHERE id = ? AND last_error IS NOT NULL',
    ).run(job.webhookId)
    return
  }
  const attempts = job.attempts + 1
  const error = answer.error ?? 'could not connect'
  if (attempts >= MAX_ATTEMPTS) {
    db.query('UPDATE notify_events SET attempts = ?2, sent_at = ?3, next_at = NULL, error = ?4 WHERE id = ?1').run(
      job.id,
      attempts,
      at,
      error,
    )
  } else {
    const next = new Date(now.getTime() + (RETRY_AFTER_MINUTES[attempts - 1] as number) * 60_000).toISOString()
    db.query('UPDATE notify_events SET attempts = ?2, next_at = ?3, error = ?4 WHERE id = ?1').run(
      job.id,
      attempts,
      next,
      error,
    )
  }
  if (attempts >= LAST_ERROR_AFTER) {
    db.query('UPDATE notify_webhooks SET last_error = ?2, last_error_at = ?3 WHERE id = ?1').run(
      job.webhookId,
      error,
      at,
    )
  }
}
