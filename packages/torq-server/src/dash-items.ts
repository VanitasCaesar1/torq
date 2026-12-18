// The inbox's routes (dashboard.md, "Console API" and "Item lifecycle"): list and read items, and a releaser's changes to
// one. Every state write is `UPDATE items … WHERE id = ? AND state = ?` with the state the writer read, and its audit row
// is the `INSERT … SELECT` that runs just before it with the same `WHERE`, so a lost race writes neither.
import {
  CHECK_KINDS,
  ITEM_STATES,
  type Item,
  type ItemKind,
  type ItemResponse,
  type ItemState,
  type ItemsResponse,
  type UpdateItemRequest,
} from 'torq-protocol'
import { itemAudit, type Where } from './checks/lifecycle'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { pageQuery } from './dash-reads'
import { readFeedback } from './feedback-read'
import { HttpError, json, readJson } from './http'
import { actorOf } from './permissions'

/** Acknowledging or resolving by hand keeps a true condition from reopening the item for this long. */
const QUIET_MS = 24 * 3_600_000
const MAX_TAGS = 20
const MAX_TAGS_PER_REQUEST = 10
const MAX_TAG_LENGTH = 32

export interface ItemDbRow {
  id: number
  app_id: string
  number: number
  kind: ItemKind
  severity: Item['severity']
  platform: Item['platform']
  channel: string | null
  release_id: string | null
  state: ItemState
  title: string
  detail: string | null
  first_at: string
  last_at: string
  quiet_until: string | null
  auto_paused_at: string | null
  assignee: string | null
  assignee_name: string | null
  acted_by: string | null
  acted_at: string | null
}

const ITEM_SELECT = `SELECT i.id, i.app_id, i.number, i.kind, i.severity, i.platform, i.channel, i.release_id, i.state,
  i.title, i.detail, i.first_at, i.last_at, i.quiet_until, i.auto_paused_at, i.assignee, i.acted_by, i.acted_at,
  u.name AS assignee_name FROM items i LEFT JOIN users u ON u.id = i.assignee`

export function toItem(row: ItemDbRow, tags: string[]): Item {
  let detail: Item['detail'] = null
  try {
    const parsed: unknown = row.detail === null ? null : JSON.parse(row.detail)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) detail = parsed as Item['detail']
  } catch {
    // A detail that is not JSON is shown as none.
  }
  return {
    appId: row.app_id,
    number: row.number,
    kind: row.kind,
    severity: row.severity,
    platform: row.platform,
    channel: row.channel,
    releaseId: row.release_id,
    state: row.state,
    title: row.title,
    detail,
    firstAt: row.first_at,
    lastAt: row.last_at,
    quietUntil: row.quiet_until,
    autoPausedAt: row.auto_paused_at,
    assignee: row.assignee,
    assigneeName: row.assignee_name,
    tags,
    actedBy: row.acted_by,
    actedAt: row.acted_at,
  }
}

const SEVERITIES: readonly string[] = ['alert', 'reminder', 'report']
const KINDS: readonly string[] = [...CHECK_KINDS, 'feedback', 'ramp_held', 'ramp_waiting', 'push_credential']

/** `GET /v1/dash/items?state&kind&severity&appId&assignee&before&limit`: newest first. A full page carries `nextBefore`, the cursor for the next. */
export async function listItems({ env, url }: DashContext): Promise<Response> {
  const { before, limit } = pageQuery(url)
  const where: string[] = []
  const binds: (string | number)[] = []
  const state = url.searchParams.get('state')
  if (state !== null) {
    if (!(ITEM_STATES as readonly string[]).includes(state)) {
      throw new HttpError('invalid_request', `state must be one of ${ITEM_STATES.join(', ')}`)
    }
    where.push('i.state = ?')
    binds.push(state)
  }
  const kind = url.searchParams.get('kind')
  if (kind !== null) {
    if (!KINDS.includes(kind)) throw new HttpError('invalid_request', `kind must be one of ${KINDS.join(', ')}`)
    where.push('i.kind = ?')
    binds.push(kind)
  }
  const severity = url.searchParams.get('severity')
  if (severity !== null) {
    if (!SEVERITIES.includes(severity)) {
      throw new HttpError('invalid_request', `severity must be one of ${SEVERITIES.join(', ')}`)
    }
    where.push('i.severity = ?')
    binds.push(severity)
  }
  for (const [param, column] of [
    ['appId', 'i.app_id'],
    ['assignee', 'i.assignee'],
  ] as const) {
    const value = url.searchParams.get(param)
    if (value !== null) {
      if (value === '') throw new HttpError('invalid_request', `${param} must not be empty`)
      where.push(`${column} = ?`)
      binds.push(value)
    }
  }
  if (before !== null) {
    where.push('i.id < ?')
    binds.push(before)
  }
  const filter = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`
  // Two reads in one batch: the page of items, and the tags of those same items. The second repeats the first's page in
  // a subquery, so the cost is one more statement however many rows there are.
  const [found, tagged] = await env.DB.batch<ItemDbRow | { item_id: number; tag: string }>([
    env.DB.prepare(`${ITEM_SELECT} ${filter} ORDER BY i.id DESC LIMIT ?`).bind(...binds, limit),
    env.DB.prepare(
      `SELECT t.item_id, t.tag FROM item_tags t
       WHERE t.item_id IN (SELECT i.id FROM items i ${filter} ORDER BY i.id DESC LIMIT ?) ORDER BY t.tag`,
    ).bind(...binds, limit),
  ])
  const tags = new Map<number, string[]>()
  for (const row of (tagged?.results ?? []) as { item_id: number; tag: string }[]) {
    tags.set(row.item_id, [...(tags.get(row.item_id) ?? []), row.tag])
  }
  const rows = (found?.results ?? []) as ItemDbRow[]
  const body: ItemsResponse = {
    items: rows.map((row) => toItem(row, tags.get(row.id) ?? [])),
    // A full page may have older items behind it: the last row's id is the cursor for them.
    ...(rows.length === limit ? { nextBefore: rows[rows.length - 1]!.id } : {}),
  }
  return json(body)
}

export function itemKey(match: RegExpExecArray): { appId: string; number: number } {
  const appId = decodeURIComponent(match[1] ?? '')
  const number = Number(match[2])
  if (!Number.isInteger(number) || number < 1) throw new HttpError('not_found', 'no such item')
  return { appId, number }
}

export async function readItem(
  db: D1Database,
  key: { appId: string; number: number },
): Promise<{ row: ItemDbRow; tags: string[] }> {
  const [found, tags] = await db.batch<ItemDbRow | { tag: string }>([
    db.prepare(`${ITEM_SELECT} WHERE i.app_id = ? AND i.number = ?`).bind(key.appId, key.number),
    db
      .prepare(
        'SELECT tag FROM item_tags WHERE item_id = (SELECT id FROM items WHERE app_id = ? AND number = ?) ORDER BY tag',
      )
      .bind(key.appId, key.number),
  ])
  const row = found?.results[0] as ItemDbRow | undefined
  if (!row) throw new HttpError('not_found', 'no such item')
  return { row, tags: (tags?.results ?? []).map((r) => (r as { tag: string }).tag) }
}

/** `GET /v1/dash/items/:appId/:number`. A feedback report also carries its details and its thread. */
export async function getItem({ env }: DashContext, match: RegExpExecArray): Promise<Response> {
  const { row, tags } = await readItem(env.DB, itemKey(match))
  const report = row.kind === 'feedback' ? await readFeedback(env.DB, row.id) : null
  const body: ItemResponse = { item: toItem(row, tags), ...report, tags }
  return json(body)
}

function parseTags(value: unknown, field: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_TAGS_PER_REQUEST) {
    throw new HttpError('invalid_request', `${field} must be a list of at most ${MAX_TAGS_PER_REQUEST} tags`)
  }
  const tags = value.map((tag: unknown) => {
    // Tags are kept in lower case, so "Billing" and "billing" are one tag.
    const text = typeof tag === 'string' ? tag.trim().toLowerCase() : ''
    // eslint-disable-next-line no-control-regex
    if (text.length < 1 || text.length > MAX_TAG_LENGTH || /[\u0000-\u001f\u007f]/.test(text)) {
      throw new HttpError(
        'invalid_request',
        `${field}: a tag is 1 to ${MAX_TAG_LENGTH} characters, with no control characters`,
      )
    }
    return text
  })
  return [...new Set(tags)]
}

function parseUpdate(body: unknown): UpdateItemRequest & { addTags: string[]; removeTags: string[] } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError('invalid_request', 'body must be an object')
  }
  const { state, assignee, addTags, removeTags } = body as Record<string, unknown>
  if (state !== undefined && !(ITEM_STATES as readonly unknown[]).includes(state)) {
    throw new HttpError('invalid_request', `state must be one of ${ITEM_STATES.join(', ')}`)
  }
  if (assignee !== undefined && assignee !== null && (typeof assignee !== 'string' || assignee === '')) {
    throw new HttpError('invalid_request', 'assignee must be a member id, or null')
  }
  const add = parseTags(addTags, 'addTags')
  const remove = parseTags(removeTags, 'removeTags')
  if (add.some((tag) => remove.includes(tag))) {
    throw new HttpError('invalid_request', 'a tag cannot be added and removed in one request')
  }
  if (state === undefined && assignee === undefined && add.length === 0 && remove.length === 0) {
    throw new HttpError('invalid_request', 'nothing to change')
  }
  return {
    ...(state === undefined ? {} : { state: state as ItemState }),
    ...(assignee === undefined ? {} : { assignee: assignee as string | null }),
    addTags: add,
    removeTags: remove,
  }
}

/**
 * What a member's state change writes. Acknowledge, resolve and reopen are the transitions the lifecycle allows a
 * member; the rest (an acknowledged item opened again, a resolved item acknowledged) are refused with 409.
 *
 * - Acknowledge and resolve set `quiet_until` to now + 24 h, so a true condition does not reopen the item for a day.
 * - A reopen clears `quiet_until`, keeps `first_at` and `last_notified_at`, so it sends nothing.
 * - An alert's resolve is `item.resolved` and its reopen is `item.opened` with `reopened: true`; every other change, and
 *   every change to a reminder or report, is `item.updated`.
 */
function stateChange(
  row: ItemDbRow,
  to: ItemState,
  quietUntil: string,
): { action: string; extra: Record<string, unknown>; set: string; binds: unknown[] } {
  const alert = row.severity === 'alert'
  if (row.state === 'open' && to === 'acknowledged') {
    return {
      action: 'item.updated',
      extra: { state: 'acknowledged' },
      set: "state = 'acknowledged', quiet_until = ?",
      binds: [quietUntil],
    }
  }
  if ((row.state === 'open' || row.state === 'acknowledged') && to === 'resolved') {
    return {
      action: alert ? 'item.resolved' : 'item.updated',
      extra: alert ? {} : { state: 'resolved' },
      set: "state = 'resolved', quiet_until = ?, clean_runs = 0",
      binds: [quietUntil],
    }
  }
  if (row.state === 'resolved' && to === 'open') {
    return {
      action: alert ? 'item.opened' : 'item.updated',
      extra: alert ? { reopened: true } : { state: 'open' },
      set: "state = 'open', quiet_until = NULL, clean_runs = 0",
      binds: [],
    }
  }
  throw new HttpError('conflict', `an item that is ${row.state} cannot be set to ${to}`)
}

/**
 * Resolves the open or acknowledged items that `where` selects, with the audit row that goes in front of the update: an
 * alert's `item.resolved`, or a reminder's or report's `item.updated`. The two audit rows exclude each other by severity,
 * and the update is the last statement. `quietUntil` keeps a true condition from reopening the item until then; null
 * leaves no quiet time, so the next finding opens it again at once. The member route passes now + 24 hours, the ramp
 * routes pass null.
 */
export function resolveItemStatements(
  db: D1Database,
  actor: string,
  at: string,
  where: Where,
  quietUntil: string | null,
): D1PreparedStatement[] {
  const open: Where = { sql: `(${where.sql}) AND state IN ('open', 'acknowledged')`, binds: where.binds }
  const only = (severity: string): Where => ({
    sql: `${open.sql} AND severity ${severity}`,
    binds: open.binds,
  })
  return [
    itemAudit(db, at, actor, 'item.resolved', only("= 'alert'")),
    itemAudit(db, at, actor, 'item.updated', only("!= 'alert'"), { state: 'resolved' }),
    db
      .prepare(
        `UPDATE items SET state = 'resolved', quiet_until = ?, clean_runs = 0, acted_by = ?, acted_at = ?
         WHERE ${open.sql}`,
      )
      .bind(quietUntil, actor, at, ...open.binds),
  ]
}

/**
 * `POST /v1/dash/items/:appId/:number`: any of a state, an assignee, and tags to add and remove. One batch: the changes
 * that a state change can lose to (assignee, tags) carry the state they read too, so a lost race applies none of them
 * and answers 409. A request that changes nothing answers 200 and writes no audit row.
 */
export async function updateItem({ env, request, principal }: DashContext, match: RegExpExecArray): Promise<Response> {
  const key = itemKey(match)
  const change = parseUpdate(await readJson(request, { requireJsonType: true }))
  const { row, tags } = await readItem(env.DB, key)
  const db = env.DB
  const actor = actorOf(principal)
  const now = requestNow(env, request)
  const at = now.toISOString()
  const quietUntil = new Date(now.getTime() + QUIET_MS).toISOString()

  // The audit row keeps the assignee's name next to the id, so the log reads "Assigned #12 to Sam" without a lookup.
  let assigneeName: string | null = null
  if (change.assignee !== undefined && change.assignee !== null) {
    const member = await db
      .prepare('SELECT u.name AS name FROM members m JOIN users u ON u.id = m.user_id WHERE m.user_id = ?')
      .bind(change.assignee)
      .first<{ name: string }>()
    if (!member) throw new HttpError('invalid_request', 'assignee must be a member')
    assigneeName = member.name
  }

  const moving = change.state !== undefined && change.state !== row.state
  /** Everything but the state change itself also needs the state to be what this request read. */
  const guard: Where = moving ? { sql: ' AND state = ?', binds: [row.state] } : { sql: '', binds: [] }
  const statements: D1PreparedStatement[] = []

  if (change.assignee !== undefined && change.assignee !== row.assignee) {
    const where: Where = {
      sql: `id = ? AND assignee IS NOT ?${guard.sql}`,
      binds: [row.id, change.assignee, ...guard.binds],
    }
    statements.push(
      itemAudit(db, at, actor, 'item.updated', where, {
        assignee: change.assignee,
        ...(assigneeName === null ? {} : { assigneeName }),
      }),
      db.prepare(`UPDATE items SET assignee = ? WHERE ${where.sql}`).bind(change.assignee, ...where.binds),
    )
  }

  const add = change.addTags.filter((tag) => !tags.includes(tag))
  const remove = change.removeTags.filter((tag) => tags.includes(tag))
  if (add.length > 0 || remove.length > 0) {
    if (tags.length + add.length - remove.length > MAX_TAGS) {
      throw new HttpError('invalid_request', `an item has at most ${MAX_TAGS} tags`)
    }
    const where: Where = { sql: `id = ?${guard.sql}`, binds: [row.id, ...guard.binds] }
    statements.push(
      itemAudit(db, at, actor, 'item.updated', where, {
        ...(add.length > 0 ? { addTags: add } : {}),
        ...(remove.length > 0 ? { removeTags: remove } : {}),
      }),
    )
    const exists = `EXISTS (SELECT 1 FROM items WHERE ${where.sql})`
    for (const tag of add) {
      statements.push(
        db
          .prepare(`INSERT OR IGNORE INTO item_tags (item_id, tag) SELECT ?, ? WHERE ${exists}`)
          .bind(row.id, tag, ...where.binds),
      )
    }
    for (const tag of remove) {
      statements.push(
        db
          .prepare(`DELETE FROM item_tags WHERE item_id = ? AND tag = ? AND ${exists}`)
          .bind(row.id, tag, ...where.binds),
      )
    }
  }

  let stateAt = -1
  if (moving) {
    const where: Where = { sql: 'id = ? AND state = ?', binds: [row.id, row.state] }
    if (row.state !== 'resolved' && change.state === 'resolved') {
      statements.push(...resolveItemStatements(db, actor, at, where, quietUntil))
    } else {
      const next = stateChange(row, change.state as ItemState, quietUntil)
      statements.push(
        itemAudit(db, at, actor, next.action, where, next.extra),
        db
          .prepare(`UPDATE items SET ${next.set}, acted_by = ?, acted_at = ? WHERE ${where.sql}`)
          .bind(...next.binds, actor, at, ...where.binds),
      )
    }
    stateAt = statements.length - 1
  }

  if (statements.length > 0) {
    const results = await db.batch(statements)
    if (stateAt >= 0 && results[stateAt]?.meta.changes === 0) {
      throw new HttpError('conflict', 'the item changed; reload and try again')
    }
  }
  const fresh = await readItem(db, key)
  const body: ItemResponse = { item: toItem(fresh.row, fresh.tags), tags: fresh.tags }
  return json(body)
}
