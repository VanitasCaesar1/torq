// The message log (notifications.md, section 9): `GET …/messages` lists an app's messages, newest first, and
// `GET …/runs/:id` shows one run with the messages it wrote. A run's `extra` (batch activities, which hold the team's
// own data) is not shown.
import type { Database } from 'bun:sqlite'
import type { NotifyMessage, NotifyMessagesResponse, NotifyRunResponse } from 'torq-protocol'
import { NotifyHttpError } from './errors'

/** Messages in one page. */
export const LOG_PAGE = 50

const STATUSES = ['queued', 'sending', 'delivery_attempted', 'sent', 'bounced', 'undelivered', 'skipped']
const bad = (message: string) => new NotifyHttpError('invalid_request', message)

export interface LogFilter {
  workflow: string | null
  recipient: string | null
  status: string | null
  cursor: string | null
}

/** Checks the query of `GET …/messages`. `recipient` is `u:<user id>` or `i:<install id>`. */
export function parseLogQuery(params: URLSearchParams): LogFilter {
  const text = (name: string, max: number): string | null => {
    const value = params.get(name)
    if (value === null) return null
    if (value === '' || value.length > max) throw bad(`${name} must be 1 to ${max} characters`)
    return value
  }
  const recipient = text('recipient', 258)
  if (recipient !== null && !/^[ui]:./.test(recipient)) throw bad('recipient must be u:<user id> or i:<install id>')
  const status = text('status', 32)
  if (status !== null && !STATUSES.includes(status)) throw bad(`status must be one of ${STATUSES.join(', ')}`)
  const cursor = text('cursor', 128)
  if (cursor !== null) {
    const at = cursor.indexOf('~')
    if (at < 0 || Number.isNaN(Date.parse(cursor.slice(0, at))) || at === cursor.length - 1) {
      throw bad('cursor is not a value an earlier answer gave as next')
    }
  }
  return { workflow: text('workflow', 64), recipient, status, cursor }
}

interface MessageRow {
  id: string
  run_id: string | null
  workflow_key: string | null
  channel: 'push' | 'inbox'
  recipient: string
  status: string
  reason: string | null
  title: string | null
  created_at: string
  interacted_at: string | null
}

const messageOf = (row: MessageRow): NotifyMessage => ({
  id: row.id,
  runId: row.run_id,
  workflow: row.workflow_key,
  channel: row.channel,
  recipient: row.recipient,
  status: row.status,
  reason: row.reason,
  title: row.title,
  createdAt: row.created_at,
  openedAt: row.interacted_at,
})

const COLUMNS = 'id, run_id, workflow_key, channel, recipient, status, reason, title, created_at, interacted_at'

/** `GET …/messages`: one page, newest first. `next` is `<created_at>~<id>`, so it still works after that message is gone. */
export function listMessages(db: Database, appId: string, filter: LogFilter): NotifyMessagesResponse {
  const where = ['app_id = ?']
  const binds: string[] = [appId]
  if (filter.workflow !== null) {
    where.push('workflow_key = ?')
    binds.push(filter.workflow)
  }
  if (filter.recipient !== null) {
    where.push('recipient = ?')
    binds.push(filter.recipient)
  }
  if (filter.status !== null) {
    where.push('status = ?')
    binds.push(filter.status)
  }
  if (filter.cursor !== null) {
    const at = filter.cursor.indexOf('~')
    const createdAt = filter.cursor.slice(0, at)
    where.push('(created_at < ? OR (created_at = ? AND id < ?))')
    binds.push(createdAt, createdAt, filter.cursor.slice(at + 1))
  }
  const rows = db
    .query(
      `SELECT ${COLUMNS} FROM notify_messages WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ${LOG_PAGE + 1}`,
    )
    .all(...binds) as MessageRow[]
  const page = rows.slice(0, LOG_PAGE)
  const last = page[page.length - 1]
  return {
    items: page.map(messageOf),
    next: rows.length > LOG_PAGE && last ? `${last.created_at}~${last.id}` : null,
  }
}

/** `GET …/runs/:id`: the run, its log, and the messages it wrote. Null when there is no such run. */
export function readRun(db: Database, appId: string, id: string): NotifyRunResponse | null {
  const run = db
    .query(
      `SELECT id, trigger_id, workflow_key, version, recipient, installs, state, step, wake_at, log, attempts, created_at,
         updated_at FROM notify_runs WHERE id = ? AND app_id = ?`,
    )
    .get(id, appId) as {
    id: string
    trigger_id: string
    workflow_key: string
    version: number
    recipient: string
    installs: string | null
    state: string
    step: number
    wake_at: string | null
    log: string | null
    attempts: number
    created_at: string
    updated_at: string
  } | null
  if (!run) return null
  const messages = db
    .query(`SELECT ${COLUMNS} FROM notify_messages WHERE run_id = ? AND app_id = ? ORDER BY created_at, id`)
    .all(id, appId) as MessageRow[]
  return {
    run: {
      id: run.id,
      triggerId: run.trigger_id,
      workflow: run.workflow_key,
      version: run.version,
      recipient: run.recipient,
      installs: run.installs === null ? null : (JSON.parse(run.installs) as string[]),
      state: run.state,
      step: run.step,
      wakeAt: run.wake_at,
      attempts: run.attempts,
      log: JSON.parse(run.log ?? '[]') as unknown[],
      createdAt: run.created_at,
      updatedAt: run.updated_at,
    },
    messages: messages.map(messageOf),
  }
}
