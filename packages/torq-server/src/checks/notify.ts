// The notification steps of a run (dashboard.md, "Notifications"): which items go to which targets, the sends, and what
// is written down about them. A run writes outbox rows in its results batch, sends the due rows (at most 20, so a run's
// subrequests stay under the free plan's limit), and records the outcomes in its finishing batch.
import type { PlannedItem } from 'torq-protocol'
import { deliver } from '../notify/deliver'
import type { Notice } from '../notify/message'
import { plannedItem, type Change } from './lifecycle'

/** How many due rows one run sends: 20 fetches, 1 device Worker call and (from PR 21) 1 R2 call make 22 subrequests. */
export const SEND_LIMIT = 20
/** An alert that stays open and unacknowledged is sent again this often. */
export const RENOTIFY_MS = 24 * 3_600_000
/**
 * The most tries a message gets: the first, then retries at least 15, 30, 60 and 120 minutes after it. A retry waits
 * this long after the try before it, so the waits add up to the 15, 30, 60 and 120 minutes.
 */
export const RETRY_AFTER_MINUTES = [15, 15, 30, 60] as const
export const MAX_ATTEMPTS = RETRY_AFTER_MINUTES.length + 1
/** The target shows `last_error` once a message has failed this many times, and until a send works. */
export const LAST_ERROR_AFTER = 4

/** An item the target takes: its `severities` is a comma-separated list that holds the item's severity. */
export const TAKES = `instr(',' || t.severities || ',', ',' || i.severity || ',') > 0`

/**
 * The ids of the open items that need a message: an alert never sent or last sent 24 hours ago or more, and a report
 * never sent. A member's reopen keeps `last_notified_at`, so it sends nothing; a check's reopen clears it. One arm per
 * case, each a seek on `items_notify`, so the many open reports that were already sent are never read. Takes `since`
 * once, for the second arm.
 */
const NEEDS_IDS = `SELECT id FROM items WHERE state = 'open' AND severity = 'alert' AND last_notified_at IS NULL
  UNION ALL SELECT id FROM items WHERE state = 'open' AND severity = 'alert' AND last_notified_at <= ?
  UNION ALL SELECT id FROM items WHERE state = 'open' AND severity = 'report' AND last_notified_at IS NULL`

/**
 * The statements that make the outbox rows and mark the items as sent, for the results batch. They read the items as the
 * batch leaves them, so an item a member acknowledged in the meantime is not sent. Every item that needs a message is
 * marked, whether or not a target takes it: a target added later gets what happens after, not what is already open.
 * `CROSS JOIN` makes the targets (a few rows) the outer loop, so with none switched on no item is read for them.
 */
export function notifyStatements(db: D1Database, now: Date): D1PreparedStatement[] {
  const at = now.toISOString()
  const since = new Date(now.getTime() - RENOTIFY_MS).toISOString()
  return [
    db
      .prepare(
        `INSERT INTO outbox (item_id, target_id, next_at)
         SELECT i.id, t.id, ? FROM alert_targets t CROSS JOIN items i
         WHERE t.enabled = 1 AND i.id IN (${NEEDS_IDS}) AND ${TAKES}
           AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.item_id = i.id AND o.target_id = t.id AND o.sent_at IS NULL)`,
      )
      .bind(at, since),
    db.prepare(`UPDATE items SET last_notified_at = ? WHERE id IN (${NEEDS_IDS})`).bind(at, since),
  ]
}

/** What the dry run lists as sent: the alerts the run would open or send again, if any target is on and takes alerts. */
export async function plannedSends(db: D1Database, changes: readonly Change[], now: Date): Promise<PlannedItem[]> {
  const { results } = await db
    .prepare('SELECT severities FROM alert_targets WHERE enabled = 1')
    .all<{ severities: string }>()
  if (!results.some((row) => row.severities.split(',').includes('alert'))) return []
  const since = new Date(now.getTime() - RENOTIFY_MS).toISOString()
  return changes
    .filter((change) => {
      switch (change.type) {
        case 'open':
          return change.finding.severity === 'alert'
        case 'reopen':
        case 'wake':
          return change.item.severity === 'alert'
        case 'touch':
          return (
            change.item.severity === 'alert' &&
            change.item.state === 'open' &&
            (change.item.last_notified_at === null || change.item.last_notified_at <= since)
          )
        default:
          return false
      }
    })
    .map(plannedItem)
}

/** A due outbox row with the target and item it is about, and what a message needs besides. */
export interface DueRow {
  id: number
  target_id: string
  attempts: number
  target_kind: string
  url: string | null
  secret: string | null
  addresses: string | null
  app_id: string
  number: number
  item_kind: string
  severity: string
  state: string
  title: string
  platform: string | null
  channel: string | null
  release_id: string | null
  /** The release's label; null when the item names no release. */
  label: number | null
  detail: string | null
  first_at: string
  last_at: string
  /** 1 when the item's release is rolling out (enabled, not paused, under 100%), otherwise 0. */
  live: number
  deployment: string | null
  console_url: string | null
  email_from: string | null
}

/**
 * Due rows of targets that are on and take the item's severity: alerts first, then the rest, oldest first within each. A
 * run sends only `SEND_LIMIT`, so a queue of reports (anyone can send feedback) must not hold an alert back. Rows of a
 * target that is off, of a severity it no longer takes, or of an item that is gone, are not read: the finishing batch
 * closes them. Only the unsent rows are sorted, and there are few.
 */
export const DUE_SQL = `SELECT o.id, o.target_id, o.attempts, t.kind AS target_kind, t.url, t.secret, t.addresses, i.app_id, i.number,
    i.kind AS item_kind, i.severity, i.state, i.title, i.platform, i.channel, i.release_id, r.label, i.detail, i.first_at, i.last_at,
    CASE WHEN r.enabled = 1 AND r.paused = 0 AND r.rollout_percent < 100 THEN 1 ELSE 0 END AS live,
    (SELECT value FROM settings WHERE key = 'name') AS deployment,
    (SELECT value FROM settings WHERE key = 'console_url') AS console_url,
    (SELECT value FROM settings WHERE key = 'email_from') AS email_from
  FROM outbox o
  JOIN alert_targets t ON t.id = o.target_id AND t.enabled = 1
  JOIN items i ON i.id = o.item_id AND ${TAKES}
  LEFT JOIN releases r ON r.id = i.release_id
  WHERE o.sent_at IS NULL AND o.next_at <= ? ORDER BY i.severity = 'alert' DESC, o.id LIMIT ?`

function parseDetail(text: string | null): Record<string, unknown> | null {
  if (text === null) return null
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** The deployment is known by its name, or by its console's host until an owner names it. */
export function deploymentName(name: string | null, consoleUrl: string | null): string {
  if (name !== null) return name
  try {
    return consoleUrl === null ? 'Torq' : new URL(consoleUrl).hostname
  } catch {
    return 'Torq'
  }
}

export function noticeOf(row: DueRow, now: Date): Notice {
  return {
    type: 'torq.item',
    deployment: deploymentName(row.deployment, row.console_url),
    sentAt: now.toISOString(),
    appId: row.app_id,
    number: row.number,
    kind: row.item_kind,
    severity: row.severity,
    state: row.state,
    title: row.title,
    platform: row.platform,
    channel: row.channel,
    releaseId: row.release_id,
    label: row.label,
    consoleUrl: row.console_url,
    rollingOut: row.live === 1,
    firstAt: row.first_at,
    lastAt: row.last_at,
    detail: parseDetail(row.detail),
  }
}

/** The outcome statements for one row: delivered, to try again later, or given up on. */
function outcome(db: D1Database, row: DueRow, error: string | null, now: Date): D1PreparedStatement[] {
  const at = now.toISOString()
  const clear = db.prepare(
    'UPDATE alert_targets SET last_error = NULL, last_error_at = NULL WHERE id = ? AND last_error IS NOT NULL',
  )
  if (error === null) {
    return [
      db
        .prepare('UPDATE outbox SET attempts = ?, sent_at = ?, error = NULL WHERE id = ? AND sent_at IS NULL')
        .bind(row.attempts + 1, at, row.id),
      // A send that works clears what the target last said.
      clear.bind(row.target_id),
    ]
  }
  const attempts = row.attempts + 1
  const statements: D1PreparedStatement[] = []
  if (attempts >= MAX_ATTEMPTS) {
    statements.push(
      db
        .prepare('UPDATE outbox SET attempts = ?, sent_at = ?, error = ? WHERE id = ? AND sent_at IS NULL')
        .bind(attempts, at, error, row.id),
    )
  } else {
    const next = new Date(now.getTime() + (RETRY_AFTER_MINUTES[attempts - 1] as number) * 60_000)
    statements.push(
      db
        .prepare('UPDATE outbox SET attempts = ?, next_at = ?, error = ? WHERE id = ? AND sent_at IS NULL')
        .bind(attempts, next.toISOString(), error, row.id),
    )
  }
  if (attempts >= LAST_ERROR_AFTER) {
    statements.push(
      db
        .prepare('UPDATE alert_targets SET last_error = ?, last_error_at = ? WHERE id = ?')
        .bind(error, at, row.target_id),
    )
  }
  return statements
}

/**
 * Closes what can never be sent: rows of a target that is off, deleted, or no longer takes the item's severity
 * (`target_off`), and rows of an item that is gone (`item_gone`, after feedback expires). A closed row has `sent_at` set.
 */
export function closeStatements(db: D1Database, now: Date): D1PreparedStatement[] {
  const at = now.toISOString()
  return [
    db
      .prepare(
        `UPDATE outbox SET sent_at = ?, error = 'item_gone'
         WHERE sent_at IS NULL AND NOT EXISTS (SELECT 1 FROM items WHERE id = outbox.item_id)`,
      )
      .bind(at),
    db
      .prepare(
        `UPDATE outbox SET sent_at = ?, error = 'target_off'
         WHERE sent_at IS NULL AND NOT EXISTS (
           SELECT 1 FROM alert_targets t JOIN items i ON i.id = outbox.item_id
           WHERE t.id = outbox.target_id AND t.enabled = 1 AND ${TAKES})`,
      )
      .bind(at),
  ]
}

/**
 * The send step: reads the due rows (one query), sends them side by side, and returns the statements that record the
 * outcomes and close what can't be sent. The run adds them to its finishing batch. `resendKey` is the console Worker's
 * `RESEND_API_KEY`; without it an email row fails with `no_resend_key` and is tried again later like any other failure.
 */
export async function sendDue(
  db: D1Database,
  now: Date,
  send: typeof fetch,
  resendKey?: string,
): Promise<{ statements: D1PreparedStatement[]; sent: number; failed: number }> {
  const { results } = await db.prepare(DUE_SQL).bind(now.toISOString(), SEND_LIMIT).all<DueRow>()
  const outcomes = await Promise.all(
    results.map(async (row) => {
      const delivery = await deliver(
        { kind: row.target_kind, url: row.url, secret: row.secret, addresses: row.addresses },
        noticeOf(row, now),
        send,
        now,
        // The target id is random, so the key is unique even when two deployments share a Resend account.
        { apiKey: resendKey, from: row.email_from, idempotencyKey: `torq-${row.target_id}-${row.id}` },
      )
      return { row, error: delivery.ok ? null : delivery.error }
    }),
  )
  const statements = outcomes.flatMap(({ row, error }) => outcome(db, row, error, now))
  statements.push(...closeStatements(db, now))
  return {
    statements,
    sent: outcomes.filter((entry) => entry.error === null).length,
    failed: outcomes.filter((entry) => entry.error !== null).length,
  }
}
