// The console's announcement routes (dashboard.md, "Console API"): list, read, publish and end. A launch reads the
// same table through `announcements.ts`.
import {
  ANNOUNCEMENT_LIMITS,
  OPEN_ENDED,
  SLUG,
  type AnnouncementResponse,
  type AnnouncementsResponse,
  type DashAnnouncement,
  type Platform,
} from 'torq-protocol'
import { BINARY } from './announcements'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { intQuery, requireQuery } from './dash-reads'
import { authorOf } from './dash-feedback'
import { readObject } from './dash-team'
import { fromBase64Url, toBase64Url } from './encoding'
import { HttpError, json } from './http'
import { actorOf } from './permissions'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
/** The time of a stored announcement, as `toISOString()` writes it. */
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
/** What a request may send for a time: ISO 8601 with a zone, so it names one moment. */
const ISO_ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/

interface Row {
  id: string
  app_id: string
  platform: Platform | null
  channel: string | null
  min_binary_version: string | null
  title: string
  body: string
  url: string | null
  starts_at: string
  ends_at: string
  created_by: string
  created_at: string
  created_by_name: string | null
}

/** The columns, and the member's name when `created_by` is `user:<id>` (the audit log's join). */
const SELECT = `SELECT a.id, a.app_id, a.platform, a.channel, a.min_binary_version, a.title, a.body, a.url, a.starts_at, a.ends_at, a.created_by, a.created_at, u.name AS created_by_name
  FROM announcements a LEFT JOIN users u ON u.id = substr(a.created_by, 6) AND a.created_by LIKE 'user:%'`

function toAnnouncement(row: Row): DashAnnouncement {
  return {
    id: row.id,
    appId: row.app_id,
    platform: row.platform,
    channel: row.channel,
    minBinaryVersion: row.min_binary_version,
    title: row.title,
    body: row.body,
    url: row.url,
    startsAt: row.starts_at,
    endsAt: row.ends_at === OPEN_ENDED ? null : row.ends_at,
    createdBy: row.created_by,
    createdByName: row.created_by === 'admin-token' ? 'Admin token' : row.created_by_name,
    createdAt: row.created_at,
  }
}

function readOne(db: D1Database, id: string): Promise<Row | null> {
  return db.prepare(`${SELECT} WHERE a.id = ?`).bind(id).first<Row>()
}

// ---- Reading --------------------------------------------------------------------------------------------------------

/** The `before` cursor: the last row's time and id, as base64url of a JSON array. */
export function cursorOf(time: string, id: string): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify([time, id])))
}

function parseCursor(text: string): { time: string; id: string } {
  const bad = new HttpError('invalid_request', 'before is not a cursor this API gave')
  const bytes = fromBase64Url(text)
  if (!bytes) throw bad
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw bad
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) throw bad
  const [time, id] = parsed
  if (typeof time !== 'string' || !TIME.test(time) || typeof id !== 'string' || id.length > 64) throw bad
  return { time, id }
}

/**
 * `GET /v1/dash/announcements?appId&show=current|ended&before=&limit=`. `current` is the announcements that have not
 * ended (showing, or scheduled), ordered `starts_at DESC, id`. `ended` is the others, ordered `ends_at DESC, id`. A page
 * starts after the cursor's `(time, id)`: a later time, or the same time and a later id, in that order, so rows that
 * share a time are neither skipped nor repeated.
 */
export async function listAnnouncements({ env, request, url }: DashContext): Promise<Response> {
  const appId = requireQuery(url, 'appId')
  const show = url.searchParams.get('show') ?? 'current'
  if (show !== 'current' && show !== 'ended') throw new HttpError('invalid_request', 'show must be current or ended')
  const limit = intQuery(url, 'limit', DEFAULT_LIMIT, MAX_LIMIT)
  const raw = url.searchParams.get('before')
  const cursor = raw === null ? null : parseCursor(raw)
  const column = show === 'current' ? 'starts_at' : 'ends_at'
  const binds: (string | number)[] = [appId, requestNow(env, request).toISOString()]
  if (cursor) binds.push(cursor.time, cursor.time, cursor.id)
  // One more row than the page holds says whether there is a next page.
  const { results } = await env.DB.prepare(
    `${SELECT} WHERE a.app_id = ? AND a.ends_at ${show === 'current' ? '>' : '<='} ?${
      cursor ? ` AND (a.${column} < ? OR (a.${column} = ? AND a.id > ?))` : ''
    } ORDER BY a.${column} DESC, a.id LIMIT ?`,
  )
    .bind(...binds, limit + 1)
    .all<Row>()
  const page = results.slice(0, limit)
  const last = page[page.length - 1]
  const body: AnnouncementsResponse = {
    announcements: page.map(toAnnouncement),
    next: results.length > limit && last ? cursorOf(last[column], last.id) : null,
  }
  return json(body)
}

/** `GET /v1/dash/announcements/:id`. */
export async function getAnnouncement({ env }: DashContext, match: RegExpExecArray): Promise<Response> {
  const row = await readOne(env.DB, decodeURIComponent(match[1] ?? ''))
  if (!row) throw new HttpError('not_found', 'no such announcement')
  const body: AnnouncementResponse = { announcement: toAnnouncement(row) }
  return json(body)
}

// ---- Publishing -----------------------------------------------------------------------------------------------------

const bad = (message: string) => new HttpError('invalid_request', message)

/** A required text field of 1 to `max` characters that is not only spaces. */
function required(body: Record<string, unknown>, key: string, max: number): string {
  const value = body[key]
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw bad(`${key} must be 1 to ${max} characters`)
  }
  return value
}

/** An optional field: absent and null are null; anything else must pass `check`. */
function optional<T>(
  body: Record<string, unknown>,
  key: string,
  check: (value: unknown) => T | null,
  message: string,
): T | null {
  const value = body[key]
  if (value === undefined || value === null) return null
  const checked = check(value)
  if (checked === null) throw bad(message)
  return checked
}

/** An ISO 8601 time with a zone, as the UTC string `toISOString()` writes. */
function timeOf(value: unknown): string | null {
  if (typeof value !== 'string' || !ISO_ZONED.test(value)) return null
  const time = new Date(value).getTime()
  return Number.isNaN(time) ? null : new Date(time).toISOString()
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > ANNOUNCEMENT_LIMITS.url) return null
  try {
    return new URL(value).protocol === 'https:' ? value : null
  } catch {
    return null
  }
}

/**
 * `POST /v1/dash/announcements`: `{ appId, title, body, url?, platform?, channel?, minBinaryVersion?, startsAt?, endsAt? }`.
 * The id is a UUID made here. `startsAt` defaults to now and `endsAt` to no end; an end must come after the start and
 * after now. The announcement and its `announcement.created` audit row land in one batch.
 */
export async function createAnnouncement({ env, request, principal }: DashContext): Promise<Response> {
  const body = await readObject(request)
  const appId = optional(
    body,
    'appId',
    (v) => (typeof v === 'string' && SLUG.test(v) ? v : null),
    'appId must be an app id',
  )
  if (appId === null) throw bad('appId is required')
  const title = required(body, 'title', ANNOUNCEMENT_LIMITS.title)
  const text = required(body, 'body', ANNOUNCEMENT_LIMITS.body)
  const url = optional(
    body,
    'url',
    httpsUrl,
    `url must be an https: link of at most ${ANNOUNCEMENT_LIMITS.url} characters`,
  )
  const platform = optional(
    body,
    'platform',
    (v) => (v === 'ios' || v === 'android' ? v : null),
    'platform must be ios or android',
  )
  const channel = optional(
    body,
    'channel',
    (v) => (typeof v === 'string' && SLUG.test(v) ? v : null),
    'channel must be a channel name',
  )
  const minBinary = optional(
    body,
    'minBinaryVersion',
    (v) => (typeof v === 'string' && v.length <= 64 && BINARY.test(v) ? v : null),
    'minBinaryVersion must look like 2.3.0 or 2.3.0/41',
  )
  const now = requestNow(env, request)
  const at = now.toISOString()
  const startsAt =
    optional(body, 'startsAt', timeOf, 'startsAt must be an ISO 8601 time with a zone, such as 2026-12-24T09:00:00Z') ??
    at
  const endsAt =
    optional(body, 'endsAt', timeOf, 'endsAt must be an ISO 8601 time with a zone, such as 2026-12-24T09:00:00Z') ??
    OPEN_ENDED
  if (endsAt <= startsAt || endsAt <= at) throw bad('endsAt must be after startsAt and after now')

  const id = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO announcements (id, app_id, platform, channel, min_binary_version, title, body, url, starts_at, ends_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, appId, platform, channel, minBinary, title, text, url, startsAt, endsAt, authorOf(principal), at),
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail)
       SELECT ?, ?, 'announcement.created', id, json_object('appId', app_id, 'title', title) FROM announcements WHERE id = ?`,
    ).bind(at, actorOf(principal), id),
  ])
  const row = await readOne(env.DB, id)
  if (!row) throw new Error('announcement missing after insert')
  const response: AnnouncementResponse = { announcement: toAnnouncement(row) }
  return json(response)
}

/**
 * `POST /v1/dash/announcements/:id/end`: sets `ends_at` to now. The audit row and the update share one `WHERE` (the
 * announcement has not ended), and the row goes first in the batch, so only a real ending is logged, once, however many
 * requests race. An announcement that has already ended is 409.
 */
export async function endAnnouncement(
  { env, request, principal }: DashContext,
  match: RegExpExecArray,
): Promise<Response> {
  const id = decodeURIComponent(match[1] ?? '')
  const at = requestNow(env, request).toISOString()
  const where = 'id = ? AND ends_at > ?'
  const [, update] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail)
       SELECT ?, ?, 'announcement.ended', id, json_object('appId', app_id, 'title', title) FROM announcements WHERE ${where}`,
    ).bind(at, actorOf(principal), id, at),
    env.DB.prepare(`UPDATE announcements SET ends_at = ? WHERE ${where}`).bind(at, id, at),
  ])
  const row = await readOne(env.DB, id)
  if (!row) throw new HttpError('not_found', 'no such announcement')
  if (update?.meta.changes === 0) throw new HttpError('conflict', 'this announcement has already ended')
  const response: AnnouncementResponse = { announcement: toAnnouncement(row) }
  return json(response)
}
