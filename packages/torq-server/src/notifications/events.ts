// Webhook events (notifications.md, sections 5 and 9): one `notify_events` row for each enabled webhook that wants an
// event, written in the same transaction as the change it reports, so an event is never lost or sent for a change that
// rolled back. `webhooks.ts` sends the rows. Nothing here awaits.
import type { Database } from 'bun:sqlite'
import { ulid } from './ids'

/** The events a webhook may ask for. */
export const WEBHOOK_EVENTS = [
  'message.sent',
  'message.undelivered',
  'message.bounced',
  'message.skipped',
  'message.seen',
  'message.read',
  'message.archived',
  'message.interacted',
  'run.completed',
  'run.failed',
] as const

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]

/** A message status that is reported as an event when a message reaches it. */
export const STATUS_EVENTS: Record<string, WebhookEvent | undefined> = {
  sent: 'message.sent',
  undelivered: 'message.undelivered',
  bounced: 'message.bounced',
}

/** A message, as an event tells a backend about it. */
export interface MessageSubject {
  kind: 'message'
  id: string
  runId: string | null
  workflow: string | null
  channel: string
  recipient: string
  status: string
  reason: string | null
}

/** A run, as `run.completed` and `run.failed` tell a backend about it. */
export interface RunSubject {
  kind: 'run'
  id: string
  workflow: string
  recipient: string
  state: string
  reason: string | null
}

export type EventSubject = MessageSubject | RunSubject

/** `u:<id>` and `i:<id>` as the recipient shape the trigger route takes: `{ user }` or `{ install }`. */
const recipientOf = (recipient: string) =>
  recipient.startsWith('u:') ? { user: recipient.slice(2) } : { install: recipient.slice(2) }

/** The ids of the enabled webhooks of an app that want an event. */
export function webhooksFor(db: Database, appId: string, type: WebhookEvent): string[] {
  const rows = db
    .query(
      `SELECT id FROM notify_webhooks WHERE app_id = ?1 AND enabled = 1
         AND EXISTS (SELECT 1 FROM json_each(events) WHERE value = ?2)`,
    )
    .all(appId, type) as { id: string }[]
  return rows.map((row) => row.id)
}

/**
 * Writes one event for each webhook that wants `type`. `subject` is read only when one does, so an app with no webhooks
 * pays for one small indexed query. It runs inside the caller's transaction.
 */
export function recordEvent(
  db: Database,
  type: WebhookEvent,
  appId: string,
  subject: () => EventSubject,
  at: string,
): void {
  const hooks = webhooksFor(db, appId, type)
  if (hooks.length === 0) return
  const found = subject()
  const insert = db.query(
    `INSERT INTO notify_events (id, webhook_id, recipient, type, payload, attempts, next_at) VALUES (?, ?, ?, ?, ?, 0, ?)`,
  )
  for (const webhookId of hooks) {
    const id = ulid(Date.parse(at))
    const body =
      found.kind === 'message'
        ? {
            message: {
              id: found.id,
              runId: found.runId,
              workflow: found.workflow,
              channel: found.channel,
              recipient: recipientOf(found.recipient),
              status: found.status,
              reason: found.reason,
            },
          }
        : {
            run: {
              id: found.id,
              workflow: found.workflow,
              recipient: recipientOf(found.recipient),
              state: found.state,
              reason: found.reason,
            },
          }
    insert.run(id, webhookId, found.recipient, type, JSON.stringify({ id, type, appId, createdAt: at, ...body }), at)
  }
}
