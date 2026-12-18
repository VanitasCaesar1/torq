// The notification inbox (notifications.md, section 6): the `inbox` step's message, the reads a device makes, the status
// changes it reports, and the unread counts the badge uses. A recipient is `u:<user id>` for a signed-in install and
// `i:<install id>` for one with no user, so the queries below are scoped by recipient and one recipient never reads
// another's messages.
//
// Only `sent` inbox messages are in the inbox. A message a preference turned off is a `skipped` row with no content,
// written for the log, and it is not counted or listed.
import type { Database } from 'bun:sqlite'
import type { NotifyInboxItem, NotifyInboxSet, NotifyInboxStatus } from 'torq-protocol'
import { NotifyHttpError } from './errors'
import { recordEvent, type WebhookEvent } from './events'
import { ulid } from './ids'

/** The most messages one read answers, and the default. */
export const MAX_INBOX_LIMIT = 100
export const DEFAULT_INBOX_LIMIT = 50
/** The most ids one status change names. */
export const MAX_STATUS_IDS = 100

const bad = (message: string) => new NotifyHttpError('invalid_request', message)

/** What an `inbox` step writes. Fields are already rendered. */
export interface InboxContent {
  title?: string
  body?: string
  url?: string
  data?: Record<string, string>
}

/** The run a message belongs to. */
export interface InboxRun {
  id: string
  app_id: string
  workflow_key: string
  recipient: string
}

/** The `inbox` step: writes one message and returns it as the inbox shows it. */
export function writeInboxMessage(db: Database, run: InboxRun, content: InboxContent, now: Date): NotifyInboxItem {
  const at = now.toISOString()
  const id = ulid(now.getTime())
  const data = content.data === undefined ? null : JSON.stringify(content.data)
  db.query(
    `INSERT INTO notify_messages (id, run_id, app_id, workflow_key, channel, recipient, status, title, body, url, data,
       created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, 'inbox', ?5, 'sent', ?6, ?7, ?8, ?9, ?10, ?10)`,
  ).run(
    id,
    run.id,
    run.app_id,
    run.workflow_key,
    run.recipient,
    content.title ?? null,
    content.body ?? null,
    content.url ?? null,
    data,
    at,
  )
  return {
    id,
    workflow: run.workflow_key,
    title: content.title ?? null,
    body: content.body ?? null,
    url: content.url ?? null,
    data: content.data ?? null,
    seenAt: null,
    readAt: null,
    archivedAt: null,
    interactedAt: null,
    createdAt: at,
  }
}

const IN_INBOX = `app_id = ?1 AND recipient = ?2 AND channel = 'inbox' AND status = 'sent'`

/** Messages the recipient has not read and has not archived: the iOS badge's `inbox_unread`. */
export function unreadCount(db: Database, appId: string, recipient: string): number {
  const row = db
    .query(`SELECT COUNT(*) AS n FROM notify_messages WHERE ${IN_INBOX} AND read_at IS NULL AND archived_at IS NULL`)
    .get(appId, recipient) as { n: number }
  return row.n
}

/** Messages the recipient has not seen and has not archived. */
export function unseenCount(db: Database, appId: string, recipient: string): number {
  const row = db
    .query(`SELECT COUNT(*) AS n FROM notify_messages WHERE ${IN_INBOX} AND seen_at IS NULL AND archived_at IS NULL`)
    .get(appId, recipient) as { n: number }
  return row.n
}

interface MessageRow {
  id: string
  workflow_key: string | null
  title: string | null
  body: string | null
  url: string | null
  data: string | null
  seen_at: string | null
  read_at: string | null
  archived_at: string | null
  interacted_at: string | null
  created_at: string
}

function itemOf(row: MessageRow): NotifyInboxItem {
  return {
    id: row.id,
    workflow: row.workflow_key,
    title: row.title,
    body: row.body,
    url: row.url,
    data: row.data === null ? null : (JSON.parse(row.data) as Record<string, unknown>),
    seenAt: row.seen_at,
    readAt: row.read_at,
    archivedAt: row.archived_at,
    interactedAt: row.interacted_at,
    createdAt: row.created_at,
  }
}

export interface InboxQuery {
  status: NotifyInboxStatus
  /** The `next` of an earlier answer. */
  before: { createdAt: string; id: string } | null
  limit: number
}

const STATUSES: readonly NotifyInboxStatus[] = ['unread', 'all', 'archived']

/** `GET /v1/notify/inbox`'s `status`, `before` and `limit`. */
export function parseInboxQuery(params: URLSearchParams): InboxQuery {
  const status = params.get('status') ?? 'unread'
  if (!(STATUSES as readonly string[]).includes(status)) throw bad('status must be unread, all or archived')
  const limitText = params.get('limit')
  let limit = DEFAULT_INBOX_LIMIT
  if (limitText !== null) {
    limit = /^\d{1,4}$/.test(limitText) ? Number(limitText) : 0
    if (limit < 1 || limit > MAX_INBOX_LIMIT) throw bad(`limit must be 1 to ${MAX_INBOX_LIMIT}`)
  }
  const cursor = params.get('before')
  let before: InboxQuery['before'] = null
  if (cursor !== null) {
    // `<created_at>~<id>`, as `next` writes it. The id alone could not say where a deleted message stood.
    const at = cursor.indexOf('~')
    const createdAt = cursor.slice(0, at)
    const id = cursor.slice(at + 1)
    if (at < 0 || Number.isNaN(Date.parse(createdAt)) || id === '' || id.length > 64) {
      throw bad('before is not a value an earlier answer gave as next')
    }
    before = { createdAt, id }
  }
  return { status: status as NotifyInboxStatus, before, limit }
}

const FILTERS: Record<NotifyInboxStatus, string> = {
  unread: 'read_at IS NULL AND archived_at IS NULL',
  all: 'archived_at IS NULL',
  archived: 'archived_at IS NOT NULL',
}

/** One page of a recipient's inbox, newest first, with the counts the badge and the bell show. */
export function listInbox(
  db: Database,
  appId: string,
  recipient: string,
  query: InboxQuery,
): { items: NotifyInboxItem[]; unread: number; unseen: number; next: string | null } {
  const rows = db
    .query(
      `SELECT id, workflow_key, title, body, url, data, seen_at, read_at, archived_at, interacted_at, created_at
       FROM notify_messages
       WHERE ${IN_INBOX} AND ${FILTERS[query.status]}
         AND (?3 IS NULL OR created_at < ?3 OR (created_at = ?3 AND id < ?4))
       ORDER BY created_at DESC, id DESC LIMIT ?5`,
    )
    .all(appId, recipient, query.before?.createdAt ?? null, query.before?.id ?? '', query.limit + 1) as MessageRow[]
  const page = rows.slice(0, query.limit)
  const last = page[page.length - 1]
  return {
    items: page.map(itemOf),
    unread: unreadCount(db, appId, recipient),
    unseen: unseenCount(db, appId, recipient),
    next: rows.length > query.limit && last ? `${last.created_at}~${last.id}` : null,
  }
}

const SETS: readonly NotifyInboxSet[] = ['seen', 'read', 'unread', 'archived', 'unarchived', 'interacted']

export interface StatusChange {
  ids: string[] | null
  set: NotifyInboxSet
}

/** The body of `POST /v1/notify/inbox/status`: `set`, and either `ids` or `all: true`. */
export function parseStatusChange(body: Record<string, unknown>): StatusChange {
  const { ids, all, set } = body
  if (typeof set !== 'string' || !(SETS as readonly string[]).includes(set)) {
    throw bad('set must be seen, read, unread, archived, unarchived or interacted')
  }
  if (all !== undefined && typeof all !== 'boolean') throw bad('all must be true or false')
  if ((ids === undefined) === (all !== true)) throw bad('send either ids or all: true')
  if (ids === undefined) return { ids: null, set: set as NotifyInboxSet }
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > MAX_STATUS_IDS ||
    !ids.every((id) => typeof id === 'string' && id !== '' && id.length <= 64)
  ) {
    throw bad(`ids must be 1 to ${MAX_STATUS_IDS} message ids`)
  }
  return { ids: [...new Set(ids as string[])], set: set as NotifyInboxSet }
}

/** What each `set` writes, and which messages it still has to change. `?1` is the time. */
const CHANGES: Record<NotifyInboxSet, { set: string; when: string }> = {
  seen: { set: 'seen_at = ?1', when: 'seen_at IS NULL' },
  read: { set: 'read_at = ?1, seen_at = COALESCE(seen_at, ?1)', when: 'read_at IS NULL' },
  unread: { set: 'read_at = NULL', when: 'read_at IS NOT NULL' },
  archived: { set: 'archived_at = ?1', when: 'archived_at IS NULL' },
  unarchived: { set: 'archived_at = NULL', when: 'archived_at IS NOT NULL' },
  // An interaction counts as a read and a sight too, as the person opened the message.
  interacted: {
    set: 'interacted_at = ?1, read_at = COALESCE(read_at, ?1), seen_at = COALESCE(seen_at, ?1)',
    when: 'interacted_at IS NULL',
  },
}

/** The webhook event a status change reports. `unread` and `unarchived` take something back and report nothing. */
const EVENT_OF: Partial<Record<NotifyInboxSet, WebhookEvent>> = {
  seen: 'message.seen',
  read: 'message.read',
  archived: 'message.archived',
  interacted: 'message.interacted',
}

/**
 * Applies a status change to the recipient's own messages only: an id that is another recipient's, or not a message,
 * changes nothing. `all` takes the messages that are not archived, or the archived ones for `unarchived`. Returns the
 * ids that changed and the unread count after. Each change is also an event for the webhooks that want it, written
 * in the same transaction.
 */
export function changeStatus(
  db: Database,
  appId: string,
  recipient: string,
  change: StatusChange,
  now: Date,
): { changed: string[]; unread: number } {
  const rule = CHANGES[change.set]
  const target =
    change.ids === null
      ? change.set === 'unarchived'
        ? 'archived_at IS NOT NULL'
        : 'archived_at IS NULL'
      : 'id IN (SELECT value FROM json_each(?4))'
  const params: (string | null)[] = [now.toISOString(), appId, recipient]
  const sql = `UPDATE notify_messages SET ${rule.set}, updated_at = ?1
    WHERE app_id = ?2 AND recipient = ?3 AND channel = 'inbox' AND status = 'sent' AND ${rule.when} AND ${target}
    RETURNING id, run_id, workflow_key`
  if (change.ids !== null) params.push(JSON.stringify(change.ids))
  return db.transaction(() => {
    const rows = db.query(sql).all(...params) as { id: string; run_id: string | null; workflow_key: string | null }[]
    const type = EVENT_OF[change.set]
    if (type !== undefined) {
      for (const row of rows) {
        recordEvent(
          db,
          type,
          appId,
          () => ({
            kind: 'message',
            id: row.id,
            runId: row.run_id,
            workflow: row.workflow_key,
            channel: 'inbox',
            recipient,
            status: 'sent',
            reason: null,
          }),
          now.toISOString(),
        )
      }
    }
    return { changed: rows.map((row) => row.id), unread: unreadCount(db, appId, recipient) }
  })()
}
