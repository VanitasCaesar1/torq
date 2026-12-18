// Retention (notifications.md, N20): push messages, their deliveries and runs are kept 30 days, inbox messages 90 days
// from creation, trigger rows (and with them idempotency keys) 30 days. The webhook outbox keeps finished events 30 days
// and throttle windows are kept 32, a day past the longest window a workflow may set.
//
// The engine runs one `retentionStep` in a slice, once the UTC day has changed, until a step finds nothing left to delete.
// A step deletes at most `RETENTION_ROWS` rows in all, so it never holds the server long. Rows that something still
// needs are kept past their age: a run that is waiting, and a trigger that a run still reads or that is still choosing
// recipients. Runs go before the triggers they read, and deliveries before their messages.
import type { Database } from 'bun:sqlite'

/** The most rows one step deletes, in all tables. */
export const RETENTION_ROWS = 500
const DAY_MS = 86_400_000
export const PUSH_DAYS = 30
export const INBOX_DAYS = 90
export const TRIGGER_DAYS = 30
export const EVENT_DAYS = 30
export const THROTTLE_DAYS = 32

export interface RetentionStep {
  deleted: number
  /** True when the step stopped at its limit, so more may be left. */
  more: boolean
}

/** Deletes expired rows, 500 at a time in all. Runs inside the engine's transaction. */
export function retentionStep(db: Database, now: Date): RetentionStep {
  const before = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString()
  const push = before(PUSH_DAYS)
  let left = RETENTION_ROWS

  // Each stage deletes up to `left` rows and says how many went. A stage that used the whole allowance may have more.
  const stages: ((limit: number) => number)[] = [
    (limit) =>
      db
        .query(
          `DELETE FROM notify_runs WHERE id IN (
             SELECT id FROM notify_runs WHERE created_at < ?1 AND state NOT IN ('waiting', 'running')
             ORDER BY created_at LIMIT ?2)`,
        )
        .run(push, limit).changes,
    (limit) =>
      db
        .query(
          `DELETE FROM notify_triggers WHERE id IN (
             SELECT t.id FROM notify_triggers t
             WHERE t.created_at < ?1 AND t.status != 'resolving'
               AND NOT EXISTS (SELECT 1 FROM notify_runs r WHERE r.trigger_id = t.id)
             ORDER BY t.created_at LIMIT ?2)`,
        )
        .run(before(TRIGGER_DAYS), limit).changes,
    // The deliveries of expired push messages, then the messages that have none left.
    (limit) =>
      db
        .query(
          `DELETE FROM notify_deliveries WHERE rowid IN (
             SELECT d.rowid FROM notify_messages m JOIN notify_deliveries d ON d.message_id = m.id
             WHERE m.channel = 'push' AND m.created_at < ?1 LIMIT ?2)`,
        )
        .run(push, limit).changes,
    (limit) => deleteMessages(db, 'push', push, limit),
    (limit) => deleteMessages(db, 'inbox', before(INBOX_DAYS), limit),
    (limit) =>
      db
        .query(
          `DELETE FROM notify_events WHERE rowid IN (
             SELECT rowid FROM notify_events WHERE sent_at IS NOT NULL AND sent_at < ?1 ORDER BY sent_at LIMIT ?2)`,
        )
        .run(before(EVENT_DAYS), limit).changes,
    (limit) =>
      db
        .query(
          `DELETE FROM notify_throttles WHERE rowid IN (
             SELECT rowid FROM notify_throttles WHERE window_start < ?1 ORDER BY window_start LIMIT ?2)`,
        )
        .run(before(THROTTLE_DAYS), limit).changes,
  ]
  for (const stage of stages) {
    const limit = left
    const deleted = stage(limit)
    left -= deleted
    if (left <= 0) return { deleted: RETENTION_ROWS, more: true }
  }
  return { deleted: RETENTION_ROWS - left, more: false }
}

/** Messages of one channel older than `cutoff` that have no delivery left. */
function deleteMessages(db: Database, channel: 'push' | 'inbox', cutoff: string, limit: number): number {
  return db
    .query(
      `DELETE FROM notify_messages WHERE id IN (
         SELECT m.id FROM notify_messages m
         WHERE m.channel = ?1 AND m.created_at < ?2
           AND NOT EXISTS (SELECT 1 FROM notify_deliveries d WHERE d.message_id = m.id)
         ORDER BY m.created_at LIMIT ?3)`,
    )
    .run(channel, cutoff, limit).changes
}
