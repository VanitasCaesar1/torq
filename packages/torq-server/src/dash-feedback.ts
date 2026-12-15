// The console's feedback routes (dashboard.md, "Console API"): a team reply, the screenshot, a project's name and its
// feedback switch, and the two things an owner does about an app user's data: export one report, erase an install.
import {
  FEEDBACK_LIMITS,
  type EraseFeedbackResponse,
  type FeedbackExport,
  type ProjectResponse,
  type ReplyResponse,
} from 'torq-protocol'
import { itemAudit, type Where } from './checks/lifecycle'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { itemKey, readItem, toItem } from './dash-items'
import { readObject } from './dash-team'
import { readFeedback, toMessage } from './feedback-read'
import { HttpError, json } from './http'
import { actorOf } from './permissions'

const MAX_PROJECT_NAME = 60
/** How many reports one erase round takes: one R2 `delete` takes up to 1,000 keys. */
const ERASE_ROUND = 500
/** Rounds per request, so a request stays inside the free plan's 50 queries (2 per round, plus the R2 calls). */
const ERASE_ROUNDS = 10

/** A member's replies are authored `user:<id>`; a token's are its actor (`admin-token`, `svc:<id>`). */
export function authorOf(principal: DashContext['principal']): string {
  return principal.kind === 'session' || principal.kind === 'personal' ? `user:${principal.userId}` : actorOf(principal)
}

/**
 * `POST /v1/dash/items/:appId/:number/messages`: a team reply to a feedback report. The reply and its `item.reply` audit
 * row go in one batch, and neither is written if the report is gone (a prune or an erase got there first).
 */
export async function reply({ env, request, principal }: DashContext, match: RegExpExecArray): Promise<Response> {
  const key = itemKey(match)
  const { body } = await readObject(request)
  if (typeof body !== 'string' || body.trim() === '' || body.length > FEEDBACK_LIMITS.message) {
    throw new HttpError('invalid_request', `body must be 1 to ${FEEDBACK_LIMITS.message} characters`)
  }
  const db = env.DB
  const item = await db
    .prepare('SELECT id, kind FROM items WHERE app_id = ? AND number = ?')
    .bind(key.appId, key.number)
    .first<{ id: number; kind: string }>()
  if (!item) throw new HttpError('not_found', 'no such item')
  if (item.kind !== 'feedback') throw new HttpError('conflict', 'only feedback reports take replies')
  const at = requestNow(env, request).toISOString()
  const where: Where = { sql: "id = ? AND kind = 'feedback'", binds: [item.id] }
  const [, inserted, written] = await db.batch([
    itemAudit(db, at, actorOf(principal), 'item.reply', where),
    db
      .prepare(
        `INSERT INTO feedback_messages (item_id, author, body, created_at)
         SELECT id, ?, ?, ? FROM items WHERE ${where.sql}`,
      )
      .bind(authorOf(principal), body, at, ...where.binds),
    db
      .prepare(
        `SELECT m.id, m.author, u.name AS author_name, m.body, m.created_at FROM feedback_messages m
         LEFT JOIN users u ON m.author = 'user:' || u.id WHERE m.id = last_insert_rowid() AND m.item_id = ?`,
      )
      .bind(item.id),
  ])
  const row = written?.results[0] as Parameters<typeof toMessage>[0] | undefined
  if (!inserted || inserted.meta.changes === 0 || !row) throw new HttpError('not_found', 'no such item')
  const response: ReplyResponse = { message: toMessage(row) }
  return json(response)
}

/**
 * `GET /v1/dash/items/:appId/:number/screenshot`: the image, with the type its first bytes had when it was received
 * (the device Worker stored that with the object). It is a picture and never a page: `nosniff`, and a sandbox policy
 * that keeps even a mislabelled file from running anything.
 */
export async function screenshot({ env }: DashContext, match: RegExpExecArray): Promise<Response> {
  const { appId, number } = itemKey(match)
  const row = await env.DB.prepare(
    `SELECT f.screenshot_key FROM feedback f JOIN items i ON i.id = f.item_id WHERE i.app_id = ? AND i.number = ?`,
  )
    .bind(appId, number)
    .first<{ screenshot_key: string | null }>()
  const object = row?.screenshot_key ? await env.BUNDLES.get(row.screenshot_key) : null
  const type = object?.httpMetadata?.contentType
  if (!object || (type !== 'image/png' && type !== 'image/jpeg')) {
    // Close the stored file: nothing reads this body.
    await object?.body.cancel().catch(() => undefined)
    throw new HttpError('not_found', 'no screenshot')
  }
  return new Response(object.body, {
    headers: {
      'content-type': type,
      'content-length': String(object.size),
      'x-content-type-options': 'nosniff',
      'content-security-policy': 'sandbox',
      'cache-control': 'private, max-age=300',
    },
  })
}

/**
 * `PUT /v1/dash/projects/:appId`: a project's display name, its feedback switch and its error reports switch. A project is an app id that has a
 * release, so any other id is 404. Only changes are written and logged, in one batch, as `project.updated`.
 */
export async function putProject({ env, request, principal }: DashContext, match: RegExpExecArray): Promise<Response> {
  const appId = decodeURIComponent(match[1] ?? '')
  const body = await readObject(request)
  for (const key of Object.keys(body)) {
    if (key !== 'name' && key !== 'feedbackEnabled' && key !== 'errorReports')
      throw new HttpError('invalid_request', `unknown field: ${key}`)
  }
  const { name } = body
  // Checked to be booleans just below.
  const feedbackEnabled = body.feedbackEnabled as boolean | undefined
  const errorReports = body.errorReports as boolean | undefined
  if (name === undefined && feedbackEnabled === undefined && errorReports === undefined) {
    throw new HttpError('invalid_request', 'nothing to change')
  }
  for (const [field, value] of [
    ['feedbackEnabled', feedbackEnabled],
    ['errorReports', errorReports],
  ] as const) {
    if (value !== undefined && typeof value !== 'boolean') {
      throw new HttpError('invalid_request', `${field} must be true or false`)
    }
  }
  let newName: string | null | undefined
  if (name !== undefined) {
    newName = name === null ? null : typeof name === 'string' ? name.trim() : ''
    if (newName !== null && (newName === '' || Array.from(newName).length > MAX_PROJECT_NAME)) {
      throw new HttpError('invalid_request', `name must be 1 to ${MAX_PROJECT_NAME} characters, or null to clear it`)
    }
  }
  const db = env.DB
  type Settings = { name: string | null; feedback_enabled: number; error_reports: number }
  const [exists, current] = await db.batch<{ found: number } | Settings>([
    db.prepare('SELECT 1 AS found FROM releases WHERE app_id = ? LIMIT 1').bind(appId),
    db.prepare('SELECT name, feedback_enabled, error_reports FROM project_settings WHERE app_id = ?').bind(appId),
  ])
  if (!exists?.results[0]) throw new HttpError('not_found', 'no such project')
  // No row means feedback off and error reports on.
  const before = (current?.results[0] as Settings | undefined) ?? { name: null, feedback_enabled: 0, error_reports: 1 }
  const after: ProjectResponse = {
    appId,
    name: newName === undefined ? before.name : newName,
    feedbackEnabled: feedbackEnabled === undefined ? before.feedback_enabled === 1 : feedbackEnabled,
    errorReports: errorReports === undefined ? before.error_reports === 1 : errorReports,
  }
  const changed = {
    ...(after.name === before.name ? {} : { name: after.name }),
    ...(after.feedbackEnabled === (before.feedback_enabled === 1) ? {} : { feedbackEnabled: after.feedbackEnabled }),
    ...(after.errorReports === (before.error_reports === 1) ? {} : { errorReports: after.errorReports }),
  }
  if (Object.keys(changed).length > 0) {
    await db.batch([
      db
        .prepare(
          `INSERT INTO project_settings (app_id, name, feedback_enabled, error_reports) VALUES (?, ?, ?, ?)
           ON CONFLICT (app_id) DO UPDATE SET name = excluded.name, feedback_enabled = excluded.feedback_enabled,
             error_reports = excluded.error_reports`,
        )
        .bind(appId, after.name, after.feedbackEnabled ? 1 : 0, after.errorReports ? 1 : 0),
      db
        .prepare('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, NULL, ?)')
        .bind(
          requestNow(env, request).toISOString(),
          actorOf(principal),
          'project.updated',
          JSON.stringify({ appId, ...changed }),
        ),
    ])
  }
  return json(after)
}

/**
 * `DELETE /v1/dash/feedback?appId&installId`: erases every report an install sent to an app, with its thread, tags and
 * screenshot. The screenshots go first: a failure there leaves the rows, so the erase can be run again, whereas rows
 * deleted first would leave objects that nothing points to. Each round of up to 500 reports is one batch with its own
 * `feedback.erased` audit row.
 */
export async function eraseFeedback({ env, request, url, principal }: DashContext): Promise<Response> {
  const appId = url.searchParams.get('appId')
  const installId = url.searchParams.get('installId')
  if (!appId || !installId) throw new HttpError('invalid_request', 'appId and installId are required')
  const db = env.DB
  const actor = actorOf(principal)
  let erased = 0
  for (let round = 0; round < ERASE_ROUNDS; round += 1) {
    const { results } = await db
      .prepare(
        `SELECT f.item_id, f.screenshot_key FROM feedback f JOIN items i ON i.id = f.item_id
         WHERE i.app_id = ? AND f.install_id = ? LIMIT ?`,
      )
      .bind(appId, installId, ERASE_ROUND)
      .all<{ item_id: number; screenshot_key: string | null }>()
    if (results.length === 0) break
    const keys = results.flatMap((row) => (row.screenshot_key === null ? [] : [row.screenshot_key]))
    if (keys.length > 0) await env.BUNDLES.delete(keys)
    const ids = JSON.stringify(results.map((row) => row.item_id))
    const rows = 'IN (SELECT value FROM json_each(?))'
    await db.batch([
      db
        .prepare('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, NULL, ?)')
        .bind(
          requestNow(env, request).toISOString(),
          actor,
          'feedback.erased',
          JSON.stringify({ appId, installId, erased: results.length }),
        ),
      db.prepare(`DELETE FROM item_tags WHERE item_id ${rows}`).bind(ids),
      db.prepare(`DELETE FROM feedback_messages WHERE item_id ${rows}`).bind(ids),
      db.prepare(`DELETE FROM feedback WHERE item_id ${rows}`).bind(ids),
      db.prepare(`DELETE FROM items WHERE kind = 'feedback' AND id ${rows}`).bind(ids),
    ])
    erased += results.length
    if (results.length < ERASE_ROUND) break
  }
  const response: EraseFeedbackResponse = { erased }
  return json(response)
}

/**
 * `GET /v1/dash/feedback/:appId/:number/export`: the report, its thread and its tags as JSON, and where its screenshot
 * can be fetched, for an owner who has been asked for what the app holds about someone.
 */
export async function exportFeedback({ env, url }: DashContext, match: RegExpExecArray): Promise<Response> {
  const key = itemKey(match)
  const { row, tags } = await readItem(env.DB, key)
  const report = row.kind === 'feedback' ? await readFeedback(env.DB, row.id) : null
  if (!report) throw new HttpError('not_found', 'no such report')
  const body: FeedbackExport = {
    item: toItem(row, tags),
    ...report,
    tags,
    screenshotUrl: report.feedback.hasScreenshot
      ? `${url.origin}/v1/dash/items/${encodeURIComponent(key.appId)}/${key.number}/screenshot`
      : null,
  }
  return json(body, 200, {
    'content-disposition': `attachment; filename="feedback-${encodeURIComponent(key.appId)}-${key.number}.json"`,
  })
}
